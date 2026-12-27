# Portfolio case study

The case study is available at `/showcase`; the operational dashboard remains at `/`. Run `npm start` to serve both.

The page has a brief introduction followed by six interactive reconstructions. Each case keeps its source documentation, outcome, limitations, and expandable technical metadata together. Fonts and the project mark are served locally under the existing content security policy. See `Manrope-OFL.txt` for the font license.

Scenario fixtures describe documented tests rather than current local events. They never invoke tools, issue approvals, generate audit records, or run native diagnostics. The native case refers to a separate signed diagnostic build, not a fresh test of the installed worker. The approval fixture does not include note content.

The cases are fixed examples. Only the menu is live: it shows how many requests are waiting on the dashboard. The page runs no tools and approves nothing.
