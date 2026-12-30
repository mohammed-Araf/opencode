// The module Claude Code function-hook mods import as `claude-code`. `modules.ts` aliases the
// `claude-code` specifier to this file before importing a mod through Bun's runtime plugin API.

export { atom, memberOf, read, update, h, Fragment } from "./facade"
export type {
  Atom,
  AtomMeta,
  ElementBuilder,
  FacadeElement,
  UiElementTable,
} from "./facade"

import { atom, h, memberOf, read, update, Fragment } from "./facade"

export default { atom, memberOf, read, update, h, Fragment }
