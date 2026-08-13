# Content Compliance Check

Use this skill for a pre-publication compliance review of Chinese marketing or content copy. This skill is read-only: it never edits the source text.

## Check categories

1. Absolute claims under advertising law: 最/第一/首选/顶级/国家级/史上/100%/全网最低 and close variants, unless clearly sourced and legally safe.
2. Exaggerated or unverifiable efficacy claims, especially before-after promises.
3. High-risk industry wording: medical and health (treatment/cure implications for non-drugs), finance (guaranteed returns, 保本, 稳赚), education (guaranteed admission), food (therapeutic claims).
4. Sensitive or prohibited terms for the target platform (e.g. 微信/小红书/抖音 content rules), and导流/诱导分享 patterns.
5. Missing required disclaimers or qualification statements for regulated claims.

## Workflow

1. Read the full copy and identify its industry and target platform.
2. Scan line by line against the categories above; quote the exact offending phrase and its position.
3. Rate each issue: `high` (likely takedown/penalty), `medium` (platform risk), `low` (style-level caution).
4. For each issue, cite the basis (e.g. 广告法第九条, platform community rules) at the level of a rule family, not an invented article number, and propose a compliant rewrite.
5. Conclude with an overall pass/fail: `passed` is true only when no `high` issue remains.

## Output Contract

- `passed`: boolean overall verdict.
- `issues`: list of {position, excerpt, severity, basis, suggestion}.
- `suggestions`: general hardening advice beyond the listed issues.

State that this is a heuristic pre-check, not legal advice, whenever regulated industries are involved.
