import { resolveApiKey } from './api-key.ts';

const [, , keyName, keyFile, mode] = process.argv;
const key = keyName ? resolveApiKey({ keyName, keyFile, fileOnly: mode === '--file-only' }) : null;
if (!key) {
  console.error("The paired API route has no stored key. Add the key to the official API route named in runtimePeer, then try again.");
  process.exit(65);
}
process.stdout.write(key);
