export const COPILOT_HANDOFF_COPY = {
  "routes": "List signed-in Microsoft 365 Copilot routes that require Work IQ.",
  "prepare": "Create or return a neutral receipt for one Microsoft 365 Copilot browser handoff. Takes a request UUID and a mode of chat or research. Do not include the prompt or any task content.",
  "status": "Reads the SQLite handoff receipt by request_id.",
  "claim": "Claims the send for a request_id. The first claim returns maySubmit=true, and every later claim returns maySubmit=false. If the reply to a claim was lost, check the browser for an existing turn.",
  "record": "Record the state observed in the visible Copilot turn as submitted or completed. Takes the request UUID and the original attempt UUID. Do not include the prompt or result.",
  "denied": "The attempt_id does not match this request_id. Read the handoff status and use the attempt_id it returns.",
  "missing": "No handoff exists for this request_id. Call copilot_handoff_prepare with it first.",
  "modeConflict": "This request_id already has a different mode. The mode, research or chat, is fixed per request_id. Use the original mode, or prepare a new request_id.",
  "routeConflict": "This request already has a different route. Use its original route or start a new request.",
  "approvalRequired": "This Microsoft 365 Copilot route needs a confirmed model, an approved data tier, and rules that allow a send without a second approval. Check Model rules and Routes in Augur.",
  "invalidTransition": "The receipt cannot move to that state. Check its status and use the original attempt UUID.",
  "instructions": "Use Copilot Chat in the signed-in Codex internal browser. Verify the expected work account. Turn Temporary Chat off and Work IQ on before entering the prompt. For m365-gpt select the newest available GPT model at its highest thinking setting. For m365-opus select the newest available Opus. For m365-auto explicitly select Auto. For research, select Research from the Chat tools and retain work sources. Verify the model, mode, Work IQ on, and Temporary Chat off after configuring the turn, immediately before claiming Send. If any required control or model cannot be verified, stop. Send only when maySubmit=true. If the outcome is uncertain, reconcile against the visible turn before taking further action. Record submitted when the turn is visible and completed when the final answer or report is visible. Pass only receipt metadata through MCP.",
  "configuration": "Set absolute paths for AUGUR_COPILOT_WORKSPACE and AUGUR_COPILOT_STATE.",
  "workspace": "Start the Copilot handoff in AUGUR_COPILOT_WORKSPACE."
};
