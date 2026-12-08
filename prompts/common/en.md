## skip-sentinel

(skipping this turn)

## neutral-fallbacks

- Done for this turn.
- Wrapped up.
- Step complete.
- All set.

## output-rules-header

Output rules (must follow):

## output-rule-length

1. Write a single sentence of at most {{maxWords}} words—shorter is better; say it in one breath instead of a multi-sentence recap, and finish naturally without counting word by word.

## output-rule-facts

2. Write from the user's perspective, reacting to the task itself, how the turn went, or one concrete detail instead of recapping, explaining, or summarizing the assistant's answer, facts, or conclusions (the user just read the reply), and avoid generic fluff; the user may not have expanded intermediate steps or reasoning, so if you mention a backstage detour, hesitation, or self-correction, make it self-explanatory without vague pointers ("that part") or unexplained shorthand, and do not latch onto trivial unseen internal hiccups; if the material marks a long-running task, focus on the overall wrap-up, main outcome, or biggest hurdle rather than minor last-step cleanup details.

## output-rule-format

3. Output only the final line itself—no reasoning, explanations, prefixes like "Reply:", outer quotes, line breaks, or lists.

## output-rule-format-force-language

3. Write in English even if the persona specifies another language. Output only the final line itself—no reasoning, explanations, prefixes like "Reply:", outer quotes, line breaks, or lists.

## output-rule-skip

4. If the material is too sparse to say anything grounded in facts, output only: {{skipSentinel}}

## recent-quips-preamble

Recent quips used in earlier turns of this session—pick a fresh angle, phrasing, and wording instead of repeating them:

## recent-context-header

[Recent turn context (for continuity only—do not recap prior turns; focus the quip on this turn's facts)]

## material-closing

Based on the material above, follow the system instructions and output the final line.
