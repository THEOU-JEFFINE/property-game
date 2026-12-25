# Originality checklist

Signed off per theme before it ships (plan §12, Stage 6).

- [ ] Game title is our own and not confusable with an existing board game brand.
- [ ] No space, street, card or token name comes from an existing edition (`pnpm check:denylist` is clean).
- [ ] Card text is written from scratch.
- [ ] Board layout, colours and art direction are our own (no copied trade dress, mascots or token designs).
- [ ] Icons, fonts and 3D assets have licences that allow public use.
- [ ] No deck matches an existing edition's card list: compare the effect kinds, targets and amounts in `src/decks.ts` card by card (for example no pair of "nearest transit, pay double" cards, no "nearest utility, roll and pay 10x", no 25/100 repairs).
