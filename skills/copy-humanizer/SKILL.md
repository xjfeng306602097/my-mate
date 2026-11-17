# Copy Humanizer

Use this skill to rewrite Chinese copy that reads as machine-generated into natural human writing, without changing its meaning or facts.

## Detect AI-flavored patterns

- Stacked parallel clauses and formulaic triads that say little.
- Hollow transitions and summaries: 首先/其次/再者/总而言之/综上所述/值得注意的是.
- Empty grandiose adjectives and slogans: 赋能/引领/全方位/极致/匠心.
- Excessive or decorative emoji and bullet-point cosplay in prose contexts.
- Over-hedged filler: 在某种程度上/不得不说/众所周知.

## Rewrite workflow

1. Identify the target platform tone first: 公众号 (conversational authority), 小红书 (personal, specific, first-person), 正式 (restrained business prose). Ask if the user did not specify.
2. Preserve every fact, number, name, and claim exactly. Never add information the source did not contain.
3. Replace formulaic scaffolding with direct sentences; vary sentence length; prefer concrete verbs over abstract nouns.
4. Cut redundancy instead of rewording it.
5. Read the rewrite aloud mentally: if a sentence sounds like a press release nobody would say, rewrite it again.

## Output Contract

- `revised_text`: the rewritten copy.
- `changes`: a short list of what was changed and why (pattern removed, tone adjusted).
- `tone`: the platform/tone the rewrite targets.

Keep the output length within roughly ±30% of the source unless the user asks otherwise.
