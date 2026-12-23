export const COPILOT_HANDOFF_COPY = {
  "prepare": "Create or return a neutral receipt for one Microsoft 365 Copilot browser handoff. Takes a request UUID and a mode of chat or research. Do not include the prompt or any task content.",
  "status": "Reads the SQLite handoff receipt by request_id.",
  "claim": "Claims the send for a request_id. The first claim returns maySubmit=true, and every later claim returns maySubmit=false. If the reply to a claim was lost, check the browser for an existing turn.",
  "record": "Record the state observed in the visible Copilot turn as submitted or completed. Takes the request UUID and the original attempt UUID. Do not include the prompt or result.",
  "denied": "The attempt_id does not match this request_id. Read the handoff status and use the attempt_id it returns.",
  "missing": "No handoff exists for this request_id. Call copilot_handoff_prepare with it first.",
  "modeConflict": "This request_id already has a different mode. The mode, research or chat, is fixed per request_id. Use the original mode, or prepare a new request_id.",
  "invalidTransition": "The receipt cannot move to that state. Check its status and use the original attempt UUID.",
  "instructions": "Use the signed-in Codex internal browser to coordinate Copilot. Verify the expected work account and select the highest available GPT thinking model. For research, open Research in Chat tools. Prepare the turn, verify the intended prompt, then claim immediately before Send. Send only when maySubmit=true. If the outcome is uncertain, reconcile against the visible turn before taking further action, and do not resend blindly. Report submitted only when the sent turn is visible. Report completed only when generation has ended and a final answer or research report is visible. Keep the prompt and result in the browser, and pass only UUIDs and states through MCP.",
  "configuration": "Set absolute paths for AUGUR_COPILOT_WORKSPACE and AUGUR_COPILOT_STATE.",
  "workspace": "Start the Copilot handoff in AUGUR_COPILOT_WORKSPACE."
};
