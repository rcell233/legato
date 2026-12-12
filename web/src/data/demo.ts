/** Re-exports canonical score types for compatibility with lib/musicxml.ts (no mock data). */
export type {
  MelNote,
  Chord,
  Track,
  Section,
  LyricLine,
  PreparedScore as Prepared,
} from './score'
export { prepareScore } from './score'
