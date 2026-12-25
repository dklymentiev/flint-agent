// The model's reasoning, kept for the length of one turn.
//
// A reasoning model carries on from a tool result better when it can read why
// it made the call; gpt-oss-120b without it often garbled the answer. In the
// history the same text is dead weight, sent and paid for on every later call.
// So it never enters `messages`: it is held here, put on the request as it
// leaves, and it goes away with the turn that made this object.

/** The budgets' measure, characters / 4. */
const tokensOf = (text) => Math.ceil(text.length / 4);

/** On unless FLINT_TURN_REASONING=0, which sends the requests as they were. */
export function createTurnReasoning(env = process.env) {
  // assistant message -> { field, text }, oldest first.
  const kept = new Map();
  let off = env.FLINT_TURN_REASONING === "0";

  return {
    /** `reasoning` is what the adapter read off the answer, or null. */
    keep(message, reasoning) {
      if (reasoning && !off) kept.set(message, reasoning);
    },

    /**
     * The messages to send. The text goes back in the field it came in: the
     * servers do not agree on the name, a strict one may refuse the other
     * name, and one that sent no reasoning gets no field at all.
     */
    attach(messages) {
      if (!kept.size) return messages;
      return messages.map((m) => {
        const r = kept.get(m);
        return r ? { ...m, [r.field]: r.text } : m;
      });
    },

    /** What attach() adds to a request, in tokens. */
    tokens() {
      let total = 0;
      for (const { text } of kept.values()) total += tokensOf(text);
      return total;
    },

    /** Over budget: forget all but the last step's. Returns the tokens freed. */
    keepLast() {
      const before = this.tokens();
      for (const m of [...kept.keys()].slice(0, -1)) kept.delete(m);
      return before - this.tokens();
    },

    clear() {
      kept.clear();
    },

    /**
     * Did the provider refuse the request over this field? Then nothing more is
     * sent back this turn, and the caller asks again. False when there was
     * nothing to take off, so the same error twice is not retried here.
     */
    refusedBy(err) {
      if (!kept.size || ![400, 422].includes(err.statusCode) || !/reasoning/i.test(err.message)) return false;
      off = true;
      kept.clear();
      return true;
    },
  };
}
