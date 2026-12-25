// The registry of child processes lives in the core package. This file stays so that start-up code
// and the mocks in tests keep their path. It has to name the './subprocess' entry: the package's
// main entry would load ws and the MCP SDK when the application starts.
export * from '@magicpot/terrarium-core/subprocess'
