// Fachada (desde SP5 M0): el agente vive en core/loop.ts (el turno), core/tool-runner.ts (las llamadas) y
// providers/local.ts (el motor local). Este archivo reexporta lo que exportaba antes, con los mismos nombres, para que el
// resto del código y las pruebas no cambien.
export { Agent, type AgentOptions } from "../core/loop"
export { ContextFull, Interrupted } from "../core/errors"
export { sanitizeMsg, transcript } from "../core/conversation"
export { CANCELLED_NOTE, DENIED_SKIP_NOTE, SKIPPED_NOTE } from "../core/tool-runner"
export {
  CLOSE_TOKENS,
  CUT_NOTE,
  FEED_PIECE_BYTES,
  GEN_RESERVE_FRACTION,
  GEN_RESERVE_MAX,
  GEN_RESERVE_MIN,
  LOST_BY_ESC,
  RESULT_RESERVE,
  SAMPLING,
  SUMMARY_MAX_TOKENS,
  SUMMARY_ROOM,
  TOKENIZE_MAX_BYTES,
  TOKENIZE_PIECE_BYTES,
  TRANSCRIPT_MAX_TOKENS,
  feedCutOk,
  splitForFeed,
  splitForTokenize,
  type PrefixLoadHooks,
  type PrefixStore,
} from "../providers/local"
