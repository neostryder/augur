// What a person sees when they set up a route: each adapter's name, what it does, and the route options it reads. The Routes page draws its form from this.
// A test in the service package checks that every adapter has an entry and that each required option is one the adapter refuses to run without.

export interface OptionSpec {
  key: string;
  label: string;
  help: string;
  kind: 'text' | 'number' | 'choice' | 'json';
  required?: boolean;
  choices?: string[];
  placeholder?: string;
}

export interface AdapterInfo {
  id: string;
  label: string;
  /** One or two sentences: what runs, and what it cannot be held to. */
  summary: string;
  /** Text the generated reference shows after the options table, for behavior that no single option controls. */
  notes?: string;
  options: OptionSpec[];
}

const model = (help: string, placeholder?: string): OptionSpec => ({ key: 'model', label: 'Model', kind: 'text', required: true, help, ...(placeholder ? { placeholder } : {}) });
const effort: OptionSpec = { key: 'effort', label: 'Reasoning effort', kind: 'text', help: 'Passed to the harness as its effort setting. Leave empty for its default.', placeholder: 'high' };
const command: OptionSpec = { key: 'command', label: 'Command', kind: 'text', help: 'Full path to the harness, for when it is not on the search path.' };
const envAllow: OptionSpec = { key: 'envAllow', label: 'Extra environment', kind: 'text', help: 'Names of environment variables the harness may read, separated by commas. Nothing else from the service is passed on.' };
const ambient: OptionSpec = { key: 'ambient', label: 'Harness context', kind: 'choice', choices: ['keep', 'trim'], help: "Whether the harness loads its own extra instructions, tools and plugins on this route. trim turns them off, keep leaves them on, and Default follows the service's Harness context setting." };

const apiExtras: OptionSpec[] = [
  { key: 'accessClientIdKey', label: 'Access client ID key name', kind: 'text', help: 'The key store name for the Cloudflare Access client ID. Set both Access key names together.' },
  { key: 'accessClientSecretKey', label: 'Access client secret key name', kind: 'text', help: 'The key store name for the Cloudflare Access client secret. The API key is still required.' },
  { key: 'headersJson', label: 'Extra headers', kind: 'json', help: 'A JSON object of request headers sent with every call. Credentials do not belong here; keep keys in the key store.', placeholder: '{"x-team": "home"}' },
  { key: 'requestClass', label: 'Priority class', kind: 'choice', choices: ['none', 'cogitator'], help: 'none sends nothing. cogitator sends x-cogitator-source (augur), x-augur-route, x-cogitator-activity and x-cogitator-class with every call. The class is low for background jobs, normal for a person typing at a terminal or a job marked urgent.' },
  { key: 'maxInput', label: 'Largest prompt', kind: 'number', help: 'The most characters of prompt, with any text attachments, the route takes. A bigger job is refused and goes to the route fallback, and is never cut. Leave empty for no limit.' },
  { key: 'maxImageMb', label: 'Largest image', kind: 'number', help: 'The largest image attachment in megabytes. Defaults to 10.' },
  { key: 'maxAudioMb', label: 'Largest audio file', kind: 'number', help: 'The largest audio attachment in megabytes. Defaults to 25.' }];

const browserBridge: OptionSpec = { key: 'browserBridge', label: 'Augur Browser extension', kind: 'choice', choices: ['false', 'true'], help: 'Give tool-enabled public and internal jobs access to their own tab group in the paired browser.' };

export const ADAPTER_INFO: readonly AdapterInfo[] = [
  { id: 'codex-exec', label: 'Codex CLI', summary: 'Runs codex exec. A read-only job is stated in the prompt, and Codex is not held to it. A named conversation resumes the same Codex session and keeps the tool tier of its first turn.',
    options: [{ key: 'model', label: 'Model', kind: 'text', help: 'Passed to codex as its model. Leave empty for the model codex chooses.' }, effort, command,
      { key: 'serviceTier', label: 'Service tier', kind: 'text', help: 'Sets service_tier on first and resumed turns. Takes 1 to 16 letters, digits, or hyphens. Leave empty to use the default.', placeholder: 'fast' },
      { key: 'serviceTierUntil', label: 'Service tier end date', kind: 'text', help: 'Last local calendar date to apply the service tier, in YYYY-MM-DD form. Leave empty to apply the tier without an end date.', placeholder: 'YYYY-MM-DD' },
      { key: 'sandbox', label: 'Codex sandbox', kind: 'choice', choices: ['read-only', 'workspace-write', 'danger-full-access'], help: 'The sandbox codex runs in. On Windows the stricter ones can fail to start, which is why the default is danger-full-access.' },
      { key: 'prefixArgsJson', label: 'Arguments before exec', kind: 'json', help: 'A JSON array of arguments placed before exec, for wrappers.' }, ambient, browserBridge] },
  { id: 'codex-api-exec', label: 'Codex CLI (OpenAI API)', summary: 'Runs Codex with the paired OpenAI API route\'s model and stored API key. Patch jobs edit an isolated copy.',
    options: [
      { key: 'keySource', label: 'Key kept in', kind: 'text', placeholder: 'runtime-peer', required: true, help: 'Set to runtime-peer to use the stored key from the paired OpenAI API route.' },
      command, effort, browserBridge,
    ] },
  { id: 'copilot-exec', label: 'GitHub Copilot CLI', summary: 'Runs the Copilot CLI in prompt mode with all tools allowed, so a read-only job is stated in the prompt and not enforced.',
    options: [model('The Copilot model id, for example claude-opus-5.5.', 'claude-opus-5.5'), command, effort, envAllow, ambient] },
  { id: 'claude-exec', label: 'Claude Code (claude-exec)', summary: 'Runs Claude models through the local Claude Code executable. Labels under claude/* use your claude.ai subscription login, and labels under claude-api/* use the configured Anthropic API key.',
    notes: 'The claude executable must be on PATH or configured on the route. Runs default to 400 max turns with no dollar cap.',
    options: [model('The Anthropic model id.', 'claude-opus-5-6'),
      { key: 'effort', label: 'Reasoning effort', kind: 'choice', choices: ['low', 'medium', 'high', 'xhigh', 'max'], help: 'The request effort overrides this route setting. Leave empty for the harness default.' }, command,
      { key: 'maxTurns', label: 'Turn count per job', kind: 'number', help: 'A whole number from 1 to 500. Defaults to 400, a guard against a runaway loop, and is always passed to the harness.' },
      { key: 'keySource', label: 'Key kept in', kind: 'choice', choices: ['store', 'env', 'runtime-peer'], help: 'claude/* labels use the claude.ai login in Claude Code and need no API key. claude-api/* labels read the Anthropic API key from the store or environment, or from the paired API route with runtime-peer.' },
      { key: 'apiKeyEnv', label: 'Key variable', kind: 'text', help: 'The environment variable name, required when keySource is env. The value must be an Anthropic API key starting with sk-ant-.' },
      { key: 'ambient', label: 'Harness context', kind: 'choice', choices: ['keep', 'trim'], help: 'Ambient trim applies to API-key runs only. Subscription runs use Claude Code\'s regular mode because bare mode skips subscription login.' },
      { key: 'allowWeb', label: 'Allow web tools', kind: 'choice', choices: ['false', 'true'], help: 'A boolean, false by default. true adds WebSearch and WebFetch to read jobs. A none job still has no built-in tools.' },
      { key: 'chrome', label: 'Claude in Chrome', kind: 'choice', choices: ['false', 'true'], help: 'Connect research or web-enabled Claude subscription jobs to the Claude in Chrome extension.' },
      browserBridge,
      { ...envAllow, help: 'Extra environment variable names, separated by commas. ANTHROPIC_ and CLAUDE_CODE_ names are refused; the wrapper controls Anthropic authentication.' }] },
  { id: 'grok-exec', label: 'Grok CLI', summary: 'Runs the Grok CLI, which has a real read mode, so a read job is held to reading. A named conversation resumes the same Grok session.',
    options: [model('The Grok model id.', 'grok-4.7'), effort, { key: 'maxTurns', label: 'Turn limit', kind: 'number', help: 'Most turns a job may take. Defaults to 60 for a read job and 400 otherwise.' }, command, envAllow] },
  { id: 'hermes-exec', label: 'Hermes Agent', summary: 'Runs the Hermes command line with a prompt and reads its usage file.',
    options: [model('The model id Hermes passes to its provider.'),
      { key: 'provider', label: 'Provider', kind: 'text', help: "The Hermes provider id passed to `hermes --provider`, such as openrouter; leave it empty to use Hermes's default provider." },
      { key: 'readMode', label: 'Hermes settings for read jobs', kind: 'choice', choices: ['safe', 'keep'], help: '`safe` (the default) runs read jobs in Hermes safe mode, which ignores your Hermes settings, including provider pins. When policy records a provider pin, read jobs require `keep`, which uses your Hermes settings and skips rules files.' }, command, envAllow] },
  { id: 'mcode-exec', label: 'MiniMax Code on the host', summary: '`mcode-exec` runs `mcode exec` on this computer in a copy of the job folder and returns the changes as a patch. Read jobs use smart permissions and a prompt restriction, but mcode cannot enforce read-only, so file writes are not blocked.',
    options: [{ key: 'model', label: 'Model', kind: 'text', help: 'The provider/model id mcode uses, or empty for mcode\'s own default model.' }, effort,
      { key: 'effortSource', label: 'Effort source', kind: 'choice', choices: ['request', 'route'], help: 'The default, `request`, gives the request effort precedence over the route effort, while `route` uses only the route effort and omits the flag if it is unset.' }, command,
      { key: 'workRoot', label: 'Workspace copies', kind: 'text', help: 'The folder where job copies are made, by default a `mcode` folder in the service data folder.' },
      { key: 'maxSteps', label: 'Step limit', kind: 'number', help: 'The most steps a job may take, by default 60 for a read job and 400 otherwise.' }, envAllow] },
  { id: 'openai-api', label: 'OpenAI-style API', summary: 'Sends one prompt to a chat completions, embeddings, or transcription endpoint and returns the text. No tools. Text files and images can go with the prompt.',
    notes: "A local gateway such as Cogitator answers HTTP 503 with the error code `preempted` when it hands its model to a person's request. The API call then waits for the number of seconds in the `Retry-After` header (20 if the header is missing, 120 at most) and sends the request again, for up to three tries in all while the job's `timeoutS` still has time left. If every try comes back preempted, the call fails with an error message starting `preempted:`. Augur treats that error like a provider limit and moves the job to the route's fallback whatever its tool tier, since none of the job ran.\n\nAn API job that loses its connection retries inside the same job. The retry logic lives in the `api-call` runner, which handles routes in the OpenAI and Anthropic request formats. The claude-api routes run on that runner too, so they get the same behavior. When the connection is refused or reset, the DNS lookup fails, or the response is cut off partway, the runner sends the request again, up to 10 requests in all. It waits 2, 4, 8, 16, 32, then 60 seconds between requests, and stops retrying once the job's `timeoutS` runs out (900 seconds by default, 300 for images). If every request fails, the job fails with `request failed after N attempts: <reason>`, and the service adds no retry of its own on top. A response that arrives with an HTTP error status gets no retry. A request that was sent and then cut off may already have been billed by the provider, so the retry can bill it twice.",
    options: [{ key: 'baseUrl', label: 'Base URL', kind: 'text', required: true, help: 'The API address up to and including /v1. It must start with https://, or http:// for this computer or a machine on the home network.', placeholder: 'https://api.openai.com/v1' },
      model('The model id the endpoint expects.'),
      { key: 'keySource', label: 'Key kept in', kind: 'choice', choices: ['env', 'store'], help: "Pick env to read the key from an environment variable you name, or store to keep it in this computer's key store. A stored key is saved on the Routes page or with `augur key set <route>`." },
      { key: 'apiKeyEnv', label: 'Key variable', kind: 'text', required: true, help: 'The name of the environment variable that holds the API key, when Key kept in is set to env. The key itself is never stored in a route.' },
      { key: 'mode', label: 'Request type', kind: 'choice', choices: ['chat', 'embeddings', 'transcribe', 'speak', 'moderation', 'images'], help: 'chat, the default, sends the prompt as a chat. embeddings sends the prompt and any text files to the embeddings endpoint, up to 256 inputs. A prompt that is a JSON array of strings counts as one input per string. The answer is a JSON object with the model, the vector length, and the vectors in input order, and the job folder keeps a copy. transcribe sends an audio file to the transcription endpoint. speak takes the speech activity and saves a WAV file in the job folder. moderation sends the prompt and any text or image files to the moderations endpoint and answers with a JSON object holding the overall verdict, the per-category flags, and the raw per-category scores. images takes generate_images without attachments or image_to_image with image attachments, saves images in the job folder, and answers with their file names.' },
      { key: 'imageSize', label: 'Image size', kind: 'text', help: 'For images, auto or WIDTHxHEIGHT. Defaults to 1024x1024.' },
      { key: 'imageQuality', label: 'Image quality', kind: 'choice', choices: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'], help: 'For images, the output quality. xhigh and max work only on the newest image models. Defaults to auto.' },
      { key: 'imageCount', label: 'Image count', kind: 'number', help: 'For images, a whole number from 1 to 4. Defaults to 1.' },
      { key: 'imageFormat', label: 'Image format', kind: 'choice', choices: ['png', 'jpeg', 'webp'], help: 'For images, the output file format. Defaults to png.' },
      { key: 'dimensions', label: 'Vector length', kind: 'number', help: 'For an embeddings route, the number of values in each vector. Callers read it from the route so they can tell when stored vectors no longer match.' },
      { key: 'maxTokens', label: 'Token limit', kind: 'number', help: 'Most tokens the answer may use. Defaults to 4096.' },
      { key: 'timeoutS', label: 'Timeout in seconds', kind: 'number', help: 'Defaults to 300 for images and 900 for other request types.' }, ...apiExtras] },
  { id: 'anthropic-api', label: 'Anthropic-style API', summary: 'Sends one prompt to a messages endpoint and returns the text. No tools. Text files and images can go with the prompt.',
    options: [{ key: 'baseUrl', label: 'Base URL', kind: 'text', required: true, help: 'The API address. It must start with https://, or http:// for this computer or a machine on the home network.', placeholder: 'https://api.anthropic.com' },
      model('The model id the endpoint expects.'),
      { key: 'keySource', label: 'Key kept in', kind: 'choice', choices: ['env', 'store'], help: "Pick env to read the key from an environment variable you name, or store to keep it in this computer's key store. A stored key is saved on the Routes page or with `augur key set <route>`." },
      { key: 'apiKeyEnv', label: 'Key variable', kind: 'text', required: true, help: 'The name of the environment variable that holds the API key, when Key kept in is set to env. The key itself is never stored in a route.' },
      { key: 'maxTokens', label: 'Token limit', kind: 'number', help: 'Most tokens the answer may use. Defaults to 4096.' },
      { key: 'cacheTtl', label: 'Prompt cache time', kind: 'choice', choices: ['5m', '1h'], help: 'How long the provider keeps the part of a prompt above the `<!-- augur:cache-break -->` line. 5m is the default and costs 1.25 times the input price to write, and 1h costs 2 times. Pick 1h when jobs that share that text arrive more than five minutes apart.' },
      { key: 'timeoutS', label: 'Timeout in seconds', kind: 'number', help: 'Defaults to 900.' }, ...apiExtras] },
  { id: 'fal-api', label: 'fal video', summary: 'Sends a prompt, and optionally a first frame, a last frame, and an audio track, to a fal video endpoint and saves the finished video in the job folder. The cost is checked against the route limit before anything is sent.',
    notes: "`fal-call` retries a request after a dropped connection, up to 10 requests in all, waiting 2, 4, 8, 16, and 32 seconds and then 60 seconds between attempts, and it stops when the job's `timeoutS` (900 seconds by default) runs out. Status checks, the result, and the video download are retried freely, since repeating them costs nothing. The submit that starts the video is retried only when the connection never opened (refused, DNS failure, or no route). If the submit was sent and the connection was then cut, `fal-call` never sends it again, because fal may have accepted and billed it, and the job fails with a message saying the submit was not sent again to avoid a second charge. Once the submit has gone through, running out of retries fails the job with `request failed after N attempts: <reason>` or `the video could not be downloaded after N attempts: <reason>`, and augurd adds no retry of its own, since that would submit the video a second time. If the submit never connected and the retries run out, the job fails with `request failed: <reason>`, and the service's network retry (`runner.networkRetries`) can then run the job again, since nothing was sent.",
    options: [{ key: 'endpoint', label: 'Endpoint', kind: 'text', required: true, help: 'The fal endpoint id.', placeholder: 'minimax/h3-max-turbo/image-to-video' },
      { key: 'usdPerSecondJson', label: 'Price per second', kind: 'json', required: true, help: 'A JSON object with the price in US dollars for one second of video at each resolution. Augur multiplies it by the length to check the cost before sending a job, and reports it as the job cost.', placeholder: '{"768P": 0.1, "1080P": 0.2}' },
      { key: 'keySource', label: 'Key kept in', kind: 'choice', choices: ['store', 'env'], help: "store, the default, reads the key from this computer's key store, saved with `augur key set <route>`. env reads it from an environment variable you name." },
      { key: 'apiKeyEnv', label: 'Key variable', kind: 'text', help: 'The name of the environment variable that holds the key, when Key kept in is set to env. The key itself is never stored in a route.' },
      { key: 'resolution', label: 'Resolution', kind: 'choice', choices: ['480P', '768P', '1080P'], help: 'Defaults to 768P.' },
      { key: 'duration', label: 'Length in seconds', kind: 'number', help: 'Defaults to 5.' },
      { key: 'promptExpansion', label: 'Prompt expansion', kind: 'choice', choices: ['disabled', 'balanced', 'quality'], help: 'How much fal rewrites the prompt before it makes the video. Defaults to balanced.' },
      { key: 'maxUsd', label: 'Limit per job in dollars', kind: 'number', help: 'A job whose estimated cost passes this is refused before it is sent. Defaults to 0.50.' },
      { key: 'timeoutS', label: 'Timeout in seconds', kind: 'number', help: 'Defaults to 900. A job still waiting then is cancelled.' },
      { key: 'maxImageMb', label: 'Largest image', kind: 'number', help: 'The largest image attachment in megabytes. Defaults to 10.' },
      { key: 'maxAudioMb', label: 'Largest audio file', kind: 'number', help: 'The largest audio attachment in megabytes. Defaults to 25.' }] },
  { id: 'grokbot-webhook', label: 'Grok Bot webhook', summary: 'Posts the task to a Grok Bot routine\'s webhook and waits for the routine to write its result into a shared folder.',
    notes: "The routine runs on its own, and Augur cannot cancel or follow it. The task and the working folder path leave this computer and go through the Grok Bot service. The request is signed with the routine's signing secret, saved with `augur key set <route>`; the secret itself is never sent. `tools` sets the mode asked of the routine: none or read asks it to read, write asks it to edit, and full asks it to open a pull request. Augur does not enforce the mode. A request that never connected, or was answered with 408, 429, or a server error, is retried, up to 10 requests in all. A request that was sent and got no answer is never sent again, because a run may already have started. A job takes no attachments and cannot return a patch. Jobs use the Grok Bot account's usage limit, and Augur records no token count or cost for them. When a step needs approval, the routine is asked to mark the job needs_approval, contact you, and carry on after your answer. Augur keeps the job open until the status changes to done or failed, or the approval wait runs out. A job that runs out of wait ends as successful with a notice at the top, so no fallback route repeats the work.",
    options: [{ key: 'webhookUrl', label: 'Webhook URL', kind: 'text', required: true, help: 'The address that starts the routine, copied from the routine\'s webhook trigger in Grok Bot. It must start with https://.' },
      { key: 'resultRoot', label: 'Result folder', kind: 'text', required: true, help: 'The full path of a folder that both Augur and the routine can reach. Each job gets its own folder inside it.' },
      { key: 'keySource', label: 'Key kept in', kind: 'choice', choices: ['store', 'env'], help: "store, the default, reads the key from this computer's key store, saved with `augur key set <route>`. env reads it from an environment variable you name." },
      { key: 'apiKeyEnv', label: 'Key variable', kind: 'text', help: 'The name of the environment variable that holds the key, when Key kept in is set to env. The key itself is never stored in a route.' },
      { key: 'timeoutS', label: 'Timeout in seconds', kind: 'number', help: 'How long to wait for the result, in seconds. Defaults to 3600 (60 minutes).' },
      { key: 'approvalNote', label: 'How to reach you', kind: 'text', help: 'Optional. Tells the Grok Bot routine how to contact you when a step needs approval, such as by text message or in a chat app you name. Sent with every job on this route. If empty, the routine chooses.' },
      { key: 'approvalWaitS', label: 'Approval wait in seconds', kind: 'number', help: 'How long Augur keeps waiting after the routine asks for your approval. Defaults to 86400 (24 hours).' }] },
  { id: 'exec', label: 'Any command', summary: 'Runs any command the route names, with no checks on what it does. It is off unless the service settings list it.',
    options: [{ key: 'command', label: 'Command', kind: 'text', required: true, help: 'The program to run.' },
      { key: 'argsJson', label: 'Arguments', kind: 'json', help: 'A JSON array of arguments.', placeholder: '["--flag", "value"]' },
      { key: 'stdin', label: 'Prompt goes to', kind: 'choice', choices: ['prompt', 'none'], help: 'Whether the command reads the prompt on standard input.' }] },
];

export const adapterInfo = (id: string): AdapterInfo | undefined => ADAPTER_INFO.find(a => a.id === id);
