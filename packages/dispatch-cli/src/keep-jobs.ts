export const SERVICE_STOP_TEXT = {
  help: 'augur service status | start | stop [--keep-jobs | --if-idle | --wait [--timeout <s>]]    Give stop at most one option. --keep-jobs stops at once and leaves running jobs and the MCP servers of open chats going for the next start to pick up. --if-idle stops only when no job is running, so an upgrade never cuts one off. --wait names the running jobs, waits for them to end, then stops.',
  conflict: 'More than one stop option was given. Use only one of --keep-jobs, --if-idle, or --wait.',
  stopFailed: 'The Augur service did not stop. Check it with augur service status, then run augur service stop again.',
};
