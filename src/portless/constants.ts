export const LOCAL_HOST = "127.0.0.1"

export const URL_EXTENSION = ".url"
export const URL_FILE_MODE = 0o600
export const URL_DIRECTORY_MODE = 0o700

export const REGISTRY_DIR_NAME = "portless"
export const REGISTRY_FILENAME = "registry.sqlite"
export const REGISTRY_FILE_MODE = 0o600
export const REGISTRY_DIRECTORY_MODE = 0o700
export const REGISTRY_BUSY_TIMEOUT_MS = 5000

export const DEFAULT_EVENTS_LIMIT = 50

export const EVENT_KIND_STARTED = "started"
export const EVENT_KIND_STOPPED = "stopped"
export const EVENT_KIND_STALE = "stale"
export const EVENT_KIND_REQUEST = "request"
export const EVENT_KIND_CONNECTED = "connected"
export const EVENT_KIND_DISCONNECTED = "disconnected"

export const FORBIDDEN_STATUS = 403
export const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/iu
