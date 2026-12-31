// A running job's question to the owner, and the words Augur uses around it.

/** `job` is the id of the job that asks, when there is one. */
export interface AskRequest { question: string; choices: string[]; job?: string }

/** `off` means no ask command is set. */
export type AskState = { state: 'waiting' } | { state: 'answered'; answer: string } | { state: 'failed'; reason: string } | { state: 'off' };

export const ASK_TEXT = {
  /** Added to the prompt of a job that can act, when an ask command is set. */
  jobNote: 'Run `augur ask "<your question>" --choice "<option>" --choice "<option>"` when a step needs the owner\'s permission, approval, or a decision that is theirs. Give the command a 10 minute tool timeout, keep your job running, and hold that step until the reply comes.\n\nAugur sends the question to the owner and prints the reply. Follow it. If it prints "No answer yet", repeat the identical command to keep waiting on the same question; the owner gets one message in total.\n\nThe question text leaves this computer, so leave out passwords, keys, and private data.',
  help: 'augur ask "<question>" [--choice <text>]... [--timeout <seconds>]\n    Ask the owner a question through askCommand and print the answer. --timeout defaults to 540 seconds.',
  usage: 'The question is missing. Usage: augur ask "<question>" [--choice <text>]... [--timeout <seconds>]',
  off: (configPath: string) => `Cannot ask the owner because askCommand is not set. Set askCommand in the config file: ${configPath}`,
  stillWaiting: 'No answer yet from the owner. Run the same `augur ask` command again with identical text to keep waiting on this question. The owner gets no second message.',
  noQuestion: 'The question is empty. Add some text.',
  answered: 'Owner answered the question',
  notStarted: (detail: string) => `Could not start the command set in askCommand: ${detail}`,
  ended: (code: number | null, errors: string) => `The command set in askCommand ended without an answer, with exit code ${code}.${errors ? `\n${errors}` : ''}`,
};
