// Loaded lazily (see fs.ts) so jszip is not required at main-process startup.
// Keep this a plain re-export: Rollup turns the dynamic import of this module into a lazy chunk.
export { default } from 'jszip'
