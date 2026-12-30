export { pluginCommand } from "./commands.ts"
export { pluginsDir, type Plugin, type PluginConfig, type PluginConfigInput } from "./config.ts"
export { OmarchyPluginError } from "./error.ts"
export { installLines, reinstallLines, statusLines, uninstallLines } from "./format.ts"
export type { LinkState } from "./link.ts"
export {
  install,
  reinstall,
  status,
  uninstall,
  validate,
  type InstallResult,
  type PluginStatus,
  type Section,
  type StaleLinkRemoval,
  type UninstallResult,
} from "./plugin.ts"
export type { ShellPlugin } from "./shell.ts"
