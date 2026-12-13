# NamBox review rules

The full rules are in AGENTS.md under "Review guidelines". In short, flag:

1. Real or realistic personal data, patient data, secrets, tokens or real email addresses.
2. Anything that sends, deletes, pays or posts without an approved proposal.
3. Tables without tenant scoping and row-level security, or writes that skip versions and the audit log.
4. Weakened tests: edited assertions, skipped tests, looser types or lint.
5. Dependencies, frameworks or services the brief does not name.
6. Work outside the issue's task contract or the current phase.
7. Machine ids or unreadable names in anything a person reads.

Skip style nits. Do not review generated files in design/screens/.
