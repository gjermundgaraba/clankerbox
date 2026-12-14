# Review code comments

Read AGENTS.md's comment rule first. Review only the supplied scope. Leave every file unchanged.

- Flag narration, banners, commented-out code and any other comment without a supported exception.
- Check lint and type suppressions against the allowed forms and their reasons. Name the symbol or operation behind an unsupported suppression.
- When a comment explains a surprise in our code, name the symbol to rename, extract, retype or reshape. For a constraint the code could enforce, say how.
- For warnings such as `IMPORTANT` or `do not remove`, check the surrounding code and [trace the rationale](rationale.md). A claimed external quirk must still apply on a live path. Identify what you couldn't verify.

Give each finding's `file:line`, the relevant rule and the evidence. Report skipped scope. Say when there are no findings.
