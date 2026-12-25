# @magicpot/terrarium-core

The part of MagicPot's Agent that runs KohakuTerrarium (KT). It is built on
[KohakuTerrarium](https://github.com/Kohaku-Lab/KohakuTerrarium): it starts and stops the KT
process, talks to it, relays its model requests and serves the canvas tools to it over MCP.

It is used only inside this repository and has not been published.

KohakuTerrarium itself and the creature files it is started with are not part of this package.
KohakuTerrarium and `magicpot_gate.py`, which is adapted from it, are under the KohakuTerrarium
License 1.0.

## Entries

- `@magicpot/terrarium-core`: the Agent and the KT runtime.
- `@magicpot/terrarium-core/subprocess`: the registry of child processes. Code that runs when the
  application starts takes this entry, so that `ws` and the MCP SDK are not loaded with it.
