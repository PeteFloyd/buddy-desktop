# Credit balance capsule

The Client contributes a refreshable card to `sidebar.footer.action`. It follows the current account, clears on sign-out or account switch, and rejects older balance replies. The Host owns credit settings, charging and Token accounting.

The expanded card shows the balance, daily limit and a 3px progress track. Normal balances use the theme blue; low balances use amber; exhausted balances use soft red; exempt accounts use teal; unavailable balances use a gray dashed track. A balance is low when it is positive and at most the greater of four request costs and 20% of the daily limit. Exhaustion takes precedence when the balance cannot cover one request.

When the sidebar passes `wide: false`, the same card uses a 36px control with an SVG progress ring and a short value. Both widths refresh on click, show brief rotation feedback, honor reduced motion, and expose the full localized balance through the accessible button label. Colors come from `--dsw-*` theme tokens.
