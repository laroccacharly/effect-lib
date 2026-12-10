export const LOCAL_HOST = "127.0.0.1"
// Asks the OS for a free port.
export const ANY_PORT = 0

// ~/.portless, moved by $PORTLESS_DIR; it and every file in it are the user's alone.
export const PORTLESS_DIR_NAME = ".portless"
export const PORTLESS_DIR_ENV = "PORTLESS_DIR"
export const PORTLESS_DIRECTORY_MODE = 0o700

export const URL_EXTENSION = ".url"
export const URL_FILE_MODE = 0o600

export const REGISTRY_FILENAME = "registry.sqlite"
export const REGISTRY_FILE_MODE = 0o600
export const REGISTRY_BUSY_TIMEOUT_MS = 5000

export const DEFAULT_EVENTS_LIMIT = 50

export const WAIT_FOR_SERVICE_TIMEOUT = "5 seconds"
export const WAIT_FOR_SERVICE_INTERVAL = "20 millis"

export const EVENT_KIND_STARTED = "started"
export const EVENT_KIND_STOPPED = "stopped"
export const EVENT_KIND_STALE = "stale"

export const FORBIDDEN_STATUS = 403
export const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/iu
