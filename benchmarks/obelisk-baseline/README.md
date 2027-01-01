# Obelisk parity baseline

This directory contains two independent, immutable acceptance contracts:

- `baseline.json` permanently retains the I0 comparison against
  `tommy0103/obelisk@f256668` and its passed gate;
- `product-baseline.json` freezes the later product comparison at
  `tommy0103/obelisk@87f2e4b3` without replacing or rewriting I0 history.

Both manifests deliberately separate claims from local delivery evidence.

Run the contract checks with:

```bash
npm run lint:baseline
```

The I0 gate is historical and remains passed. The independent Product Parity
gate remains `in-progress` until its isolated-HOME black-box journey and release
artifacts are checked in. Later upstream rescans may add observations, but must
not move either pinned revision or rewrite an accepted gate.
