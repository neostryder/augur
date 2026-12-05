import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { compileFunction } from 'node:vm';
import { build } from 'esbuild';
import ts from 'typescript-parser';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Fingerprints = Record<string, string>;
export interface Surface {
  exports: Fingerprints;
  declarations: Fingerprints;
  methods: Fingerprints;
  tools: Record<string, Json>;
}
export interface Source {
  root: string;
  read(path: string): string | undefined;
  exists(path: string): boolean;
  directoryExists(path: string): boolean;
}

const protocol = 'packages/dispatch-protocol/src/index.ts';
const mcp = 'packages/mcp/src/server.ts';
const workspace: Record<string, string> = {
  '@augur/core': 'packages/core/src/index.ts',
  '@augur/dispatch-protocol': protocol,
  '@augur/augurd/client': 'packages/augurd/src/client.ts',
};
const slash = (path: string) => path.replaceAll('\\', '/');

export function object(value: Json | undefined): value is Record<string, Json> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered((value as Record<string, unknown>)[key])]));
}

export const canonical = (value: unknown): string => JSON.stringify(ordered(value));
export const hash = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

export function protocolSurface(source: Source): Omit<Surface, 'tools'> & { version: string } {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true, types: [], paths: Object.fromEntries(Object.entries(workspace).map(([name, path]) => [name, [resolve(source.root, path)]])),
  };
  const host = ts.createCompilerHost(options);
  const sourcePath = (path: string) => slash(relative(source.root, path));
  const isWorkspaceSource = (path: string) => /^packages\/[^/]+\/src(?:\/|$)/.test(sourcePath(path));
  const readFile = host.readFile;
  const fileExists = host.fileExists;
  const directoryExists = host.directoryExists;
  host.readFile = path => isWorkspaceSource(path) ? source.read(sourcePath(path)) : readFile(path);
  host.fileExists = path => isWorkspaceSource(path) ? source.exists(sourcePath(path)) : fileExists(path);
  host.directoryExists = path => isWorkspaceSource(path) ? source.directoryExists(sourcePath(path)) : directoryExists?.(path) ?? true;
  const entry = join(source.root, protocol);
  const program = ts.createProgram([entry], options, host);
  const checker = program.getTypeChecker();
  const entryFile = program.getSourceFile(entry);
  const module = entryFile && checker.getSymbolAtLocation(entryFile);
  if (!module) throw new Error(`Cannot read exports from ${protocol}.`);
  const diagnostics = program.getSyntacticDiagnostics().filter(d => d.file && isWorkspaceSource(d.file.fileName));
  if (diagnostics[0]) throw new Error(ts.flattenDiagnosticMessageText(diagnostics[0].messageText, '\n'));

  const types = ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Enum | ts.SymbolFlags.Class;
  const resolveSymbol = (symbol: ts.Symbol) => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const queue = new Map<string, readonly ts.Declaration[]>();
  const exports = new Map<string, string>();
  const declarations = new Map<string, string>();
  const methods = new Map<string, string>();
  let version = '';
  let methodId: string | undefined;

  function track(symbol: ts.Symbol): string | undefined {
    const target = resolveSymbol(symbol);
    const nodes = (target.declarations ?? []).filter(node => {
      if (!isWorkspaceSource(node.getSourceFile().fileName)) return false;
      return ts.isSourceFile(node.parent) || (ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent) && ts.isSourceFile(node.parent.parent.parent));
    });
    if (!nodes[0]) return undefined;
    const id = `${sourcePath(nodes[0].getSourceFile().fileName)}#${target.name}`;
    if (!queue.has(id)) queue.set(id, nodes);
    return id;
  }

  for (const exported of checker.getExportsOfModule(module)) {
    const target = resolveSymbol(exported);
    if (exported.name === 'AUGUR_API_VERSION') {
      const declaration = target.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isStringLiteral(declaration.initializer)) {
        version = declaration.initializer.text;
      }
    } else if (target.flags & types || exported.name === 'PROTOCOL_VERSION') {
      const id = track(target);
      if (!id) throw new Error(`Cannot read the declaration of ${exported.name}.`);
      exports.set(exported.name, id);
      if (exported.name === 'Methods') methodId = id;
    }
  }

  // The syntax tree preserves type syntax and resolved references while ignoring trivia and source positions.
  function render(node: ts.Node): unknown {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node)) {
      const members = node.members.map(member => canonical(render(member)));
      if (node.members.every(member => ts.isPropertySignature(member) && !ts.isComputedPropertyName(member.name))) members.sort();
      if (ts.isTypeLiteralNode(node)) return ['object', members];
      return ['interface', node.name.text, node.typeParameters?.map(render), node.heritageClauses?.map(render), members];
    }
    if (ts.isFunctionDeclaration(node)) {
      const signature = checker.getSignatureFromDeclaration(node);
      return ['function', node.typeParameters?.map(render), node.parameters.map(render), node.type ? render(node.type) : signature && checker.signatureToString(signature)];
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      return ['identifier', (symbol && track(symbol)) ?? node.text];
    }
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [node.kind, node.text];
    const children = node.getChildren().filter(child => child.kind !== ts.SyntaxKind.JSDocComment);
    const last = children.at(-1)?.kind;
    if (last === ts.SyntaxKind.SemicolonToken || (last === ts.SyntaxKind.CommaToken && ts.isPropertySignature(node))) children.pop();
    return [node.kind, children.length ? children.map(render) : node.getText()];
  }

  for (const [id, nodes] of queue) {
    const node = nodes[0];
    if (id === methodId && nodes.length === 1 && node && ts.isInterfaceDeclaration(node) && !node.heritageClauses && !node.typeParameters &&
      node.members.every(member => ts.isPropertySignature(member) && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)))) {
      declarations.set(id, hash(['interface', node.name.text]));
      for (const member of node.members) {
        if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name) && !ts.isStringLiteral(member.name)) continue;
        if (methods.has(member.name.text)) throw new Error(`Duplicate RPC method ${member.name.text}.`);
        methods.set(member.name.text, hash(render(member)));
      }
    } else {
      declarations.set(id, hash(nodes.map(render)));
    }
  }
  return { exports: Object.fromEntries(exports), declarations: Object.fromEntries(declarations), methods: Object.fromEntries(methods), version };
}

export function normalizeSchema(schema: Json): Json {
  if (!object(schema)) return schema;
  const entries = Object.entries(schema).filter(([key]) => !['description', 'title', 'examples', '$comment'].includes(key));
  return Object.fromEntries(entries.map(([key, value]) => {
    if ((key === 'required' || key === 'enum') && Array.isArray(value)) return [key, [...value].sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0)];
    if (['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'].includes(key) && object(value)) {
      return [key, Object.fromEntries(Object.entries(value).map(([name, property]) => [name, normalizeSchema(property)]))];
    }
    if (['items', 'additionalProperties', 'unevaluatedProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else'].includes(key)) return [key, normalizeSchema(value)];
    if (['anyOf', 'oneOf', 'allOf', 'prefixItems'].includes(key) && Array.isArray(value)) return [key, value.map(normalizeSchema)];
    return [key, value];
  }));
}

export async function mcpSurface(source: Source): Promise<Surface['tools']> {
  const result = await build({
    absWorkingDir: source.root, entryPoints: [mcp], bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
    plugins: [{
      name: 'api-sources',
      setup(builder) {
        builder.onResolve({ filter: /^@modelcontextprotocol\/sdk\/server\/mcp\.js$/ }, () => ({ path: 'mcp-registration', namespace: 'api' }));
        builder.onLoad({ filter: /.*/, namespace: 'api' }, () => ({
          contents: `import { z } from 'zod';
            export class McpServer {
              registrations = [];
              registerTool(name, { inputSchema }) {
                const schema = inputSchema?.safeParse ? inputSchema : z.object(inputSchema ?? {});
                this.registrations.push([name, z.toJSONSchema(schema, { io: 'input' })]);
              }
            }`,
          resolveDir: join(source.root, 'packages/mcp'),
        }));
        builder.onResolve({ filter: /^(\.|@augur\/|packages\/)/ }, args => {
          const target = workspace[args.path] ?? (args.path.startsWith('@augur/') ? undefined : resolve(args.resolveDir, args.path));
          if (!target) return undefined;
          const path = slash(isAbsolute(target) ? relative(source.root, target) : target);
          for (const candidate of [path.replace(/\.js$/, '.ts'), path, `${path}.ts`, `${path}/index.ts`]) {
            if (source.exists(candidate)) return { path: join(source.root, candidate), namespace: 'api-source' };
          }
          return { errors: [{ text: `Cannot read API source ${path}.` }] };
        });
        builder.onLoad({ filter: /.*/, namespace: 'api-source' }, args => ({
          contents: source.read(slash(relative(source.root, args.path))), loader: 'ts', resolveDir: dirname(args.path),
        }));
        builder.onResolve({ filter: /^[^./]/ }, args => args.namespace === 'api' || args.namespace === 'api-source' ? { path: args.path, external: true } : undefined);
      },
    }],
  });
  if (!result.outputFiles[0]) throw new Error('Cannot load MCP tool registrations.');
  const module = { exports: {} as { buildServer(tools: object, version: string): { registrations: [string, Json][] } } };
  compileFunction(result.outputFiles[0].text, ['require', 'module'])(createRequire(join(source.root, 'packages/mcp/package.json')), module);
  // The registration shim reads input definitions without connecting transports or calling handlers.
  const { registrations } = module.exports.buildServer({}, '0.0.0');
  const tools = Object.fromEntries(registrations.map(([name, schema]) => [name, normalizeSchema(schema)]));
  if (Object.keys(tools).length !== registrations.length) throw new Error('MCP tool registrations contain duplicate names.');
  return tools;
}

export async function readSurface(source: Source): Promise<{ version: string; surface: Surface }> {
  const { version, ...protocol } = protocolSurface(source);
  return { version, surface: { ...protocol, tools: await mcpSurface(source) } };
}
