export function getDefaultPluginSocketPath(homeDir?: string): string;

export function parseHookCliArgs(argv?: string[]): { socketPath: string | null };

export function sendSocketMessageFireAndWait(
  socketPath: string,
  payload: Record<string, unknown>,
  timeoutMs?: number
): Promise<boolean>;

export function processHookInput(
  rawStdin: string,
  deps?: {
    socketPath?: string;
    env?: Record<string, string | undefined>;
    now?: () => number;
    socketTimeoutMs?: number;
  }
): Promise<string>;
