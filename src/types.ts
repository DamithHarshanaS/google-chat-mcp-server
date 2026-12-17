export interface AppConfig {
  google: GoogleConfig;
  logging: LoggingConfig;
}

export interface GoogleConfig {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  access_token: string;
  refresh_token: string;
  token_expiry: string;
}

export interface LoggingConfig {
  level: string;
  enable_request_log: boolean;
  request_log_dir: string;
}

export interface ToolLogEntry {
  timestamp?: string;
  tool: string;
  input: unknown;
  success: boolean;
  latency_ms: number;
  result_summary?: string;
  error?: string | null;
}

export interface ChatSpaceSummary {
  name: string;
  displayName: string;
  spaceType: string;
  threaded: boolean;
  lastActiveTime: string;
}

export interface ChatMessageSummary {
  name: string;
  createTime: string;
  lastUpdateTime: string;
  sender: string;
  thread: string;
  isThreadReply: boolean;
  text: string;
  attachments: string[];
}
