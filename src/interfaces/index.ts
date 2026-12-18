import type { MikroAuth } from 'mikroauth';
import type { MikroChat } from '../MikroChat';
import type { OAuthConfiguration } from '../oauth/interfaces';

type UnixTimestamp = number;

export type PaginationOptions = {
  limit?: number;
  before?: string;
};

export type ThreadMeta = {
  replyCount: number;
  lastReplyAt: UnixTimestamp;
  lastReplyBy: { id: string; userName: string };
  participants: string[];
};

export type User = {
  id: string;
  userName: string;
  email: string;
  isAdmin: boolean;
  createdAt: UnixTimestamp;
  addedBy?: string;
  passwordHash?: string;
};

export type UserPresenceStatus = 'online' | 'away' | 'offline';

export type UserPresence = {
  userId: string;
  status: UserPresenceStatus;
  lastSeen: UnixTimestamp;
};

export type Channel = {
  id: string;
  name: string;
  topic?: string;
  isPrivate?: boolean;
  members?: string[];
  pinnedMessageIds?: string[];
  createdAt?: UnixTimestamp;
  updatedAt?: UnixTimestamp;
  createdBy?: string;
};

export type FileAttachment = {
  filename: string;
  originalName: string;
  contentType: string;
  size: number;
};

export type Message = {
  id: string;
  content: string;
  author: {
    id: string;
    userName: string;
    isBot?: boolean;
  };
  images?: string[];
  attachments?: FileAttachment[];
  quotedMessageId?: string;
  mentions?: string[];
  pinnedAt?: UnixTimestamp;
  channelId: string;
  createdAt: UnixTimestamp;
  updatedAt?: UnixTimestamp;
  reactions: Record<string, string[]>;
  threadId?: string;
  threadMeta?: ThreadMeta;
};

export type Conversation = {
  id: string;
  participants: [string, string];
  createdAt: UnixTimestamp;
  updatedAt?: UnixTimestamp;
  lastMessageAt?: UnixTimestamp;
};

export type Webhook = {
  id: string;
  name: string;
  channelId: string;
  token: string;
  createdAt: UnixTimestamp;
  createdBy: string;
};

export type AuditLogEntry = {
  id: string;
  action: string;
  actorId?: string;
  targetType: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  createdAt: UnixTimestamp;
};

export type ChatConfiguration = {
  initialUser: {
    id: string;
    userName: string;
    email: string;
    password?: string;
  };
  messageRetentionDays: number;
  maxMessagesPerChannel: number;
};

export type ServerSettings = {
  config: ServerConfiguration;
  auth: MikroAuth;
  chat: MikroChat;
  isInviteRequired: boolean;
  hasEmailConfig: boolean;
  authMode: AuthMode;
  appUrl: string;
  oauth?: OAuthConfiguration;
};

/**
 * Authentication mode for production use.
 * 'magic-link' sends a one-time login link via email.
 * 'password' uses traditional email + password credentials.
 * 'dev' mode is a simple development mode without authentication.
 */
export type AuthMode = 'magic-link' | 'password' | 'dev';

export type ServerSentEvent =
  // Messages
  | { type: 'NEW_MESSAGE'; payload: Message }
  | { type: 'UPDATE_MESSAGE'; payload: Message }
  | { type: 'DELETE_MESSAGE'; payload: { id: string; channelId: string } }
  // Channels
  | { type: 'NEW_CHANNEL'; payload: Channel }
  | { type: 'DELETE_CHANNEL'; payload: Channel }
  | { type: 'UPDATE_CHANNEL'; payload: Channel }
  // Reactions
  | {
      type: 'NEW_REACTION';
      payload: { messageId: string; userId: string; reaction: string };
    }
  | {
      type: 'DELETE_REACTION';
      payload: { messageId: string; userId: string; reaction: string };
    }
  // Users
  | {
      type: 'NEW_USER';
      payload: { id: string; userName: string; email: string; isAdmin: boolean };
    }
  | {
      type: 'REMOVE_USER';
      payload: { id: string; email: string };
    }
  | {
      type: 'USER_EXIT';
      payload: { id: string; userName: string };
    }
  | {
      type: 'UPDATE_USER';
      payload: { id: string; userName: string; isAdmin: boolean };
    }
  // Direct Messages / Conversations
  | { type: 'NEW_CONVERSATION'; payload: Conversation }
  | {
      type: 'NEW_DM_MESSAGE';
      payload: Message & { participants: [string, string] };
    }
  | {
      type: 'UPDATE_DM_MESSAGE';
      payload: Message & { participants: [string, string] };
    }
  | {
      type: 'DELETE_DM_MESSAGE';
      payload: {
        id: string;
        conversationId: string;
        participants: [string, string];
      };
    }
  // Threads
  | {
      type: 'NEW_THREAD_REPLY';
      payload: {
        parentMessageId: string;
        channelId: string;
        reply: Message;
        threadMeta: ThreadMeta;
      };
    }
  | { type: 'UPDATE_THREAD_REPLY'; payload: Message }
  | {
      type: 'DELETE_THREAD_REPLY';
      payload: {
        id: string;
        threadId: string;
        channelId: string;
        threadMeta: ThreadMeta | null;
      };
    }
  // Webhooks
  | {
      type: 'NEW_WEBHOOK';
      payload: { id: string; name: string; channelId: string };
    }
  | {
      type: 'DELETE_WEBHOOK';
      payload: { id: string; channelId: string };
    }
  // Server settings
  | {
      type: 'UPDATE_SERVER_SETTINGS';
      payload: { name: string };
    }
  // Presence
  | {
      type: 'PRESENCE_UPDATE';
      payload: UserPresence;
    };

export interface DatabaseOperations {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, expirySeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  list<T>(prefix: string): Promise<T[]>;
}

/**
 * @description Storage interface for MikroChat.
 */
export interface StorageProvider {
  set(key: string, value: string, expirySeconds?: number): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;

  getUserById(id: string): Promise<User | null>;
  getUserByUsername(userName: string): Promise<User | null>;
  createUser(user: User): Promise<void>;
  listUsers(): Promise<User[]>;

  getChannelById(id: string): Promise<Channel | null>;
  getChannelByName(name: string): Promise<Channel | null>;
  createChannel(channel: Channel): Promise<void>;
  deleteChannel(id: string): Promise<void>;
  listChannels(): Promise<Channel[]>;

  getMessageById(id: string): Promise<Message | null>;
  listMessages(): Promise<Message[]>;
  listMessagesByChannel(channelId: string, options?: PaginationOptions): Promise<Message[]>;
  createMessage(message: Message): Promise<void>;
  updateMessage(message: Message): Promise<void>;
  deleteMessage(id: string): Promise<void>;

  addReaction(messageId: string, userId: string, reaction: string): Promise<Message | null>;
  removeReaction(messageId: string, userId: string): Promise<Message | null>;

  getServerSettings(): Promise<{ name: string } | null>;
  updateServerSettings(settings: { name: string }): Promise<void>;

  getConversationById(id: string): Promise<Conversation | null>;
  getConversationByParticipants(userId1: string, userId2: string): Promise<Conversation | null>;
  createConversation(conversation: Conversation): Promise<void>;
  updateConversation(conversation: Conversation): Promise<void>;
  listConversations(): Promise<Conversation[]>;
  listConversationsForUser(userId: string): Promise<Conversation[]>;
  listMessagesByConversation(
    conversationId: string,
    options?: PaginationOptions
  ): Promise<Message[]>;

  listMessagesByThread(threadId: string, options?: PaginationOptions): Promise<Message[]>;

  getWebhookById(id: string): Promise<Webhook | null>;
  getWebhookByToken(token: string): Promise<Webhook | null>;
  listWebhooks(): Promise<Webhook[]>;
  listWebhooksByChannel(channelId: string): Promise<Webhook[]>;
  createWebhook(webhook: Webhook): Promise<void>;
  deleteWebhook(id: string): Promise<void>;

  createAuditLogEntry(entry: AuditLogEntry): Promise<void>;
  listAuditLog(): Promise<AuditLogEntry[]>;
}

export type ConfigurationOptions = {
  config?: CombinedOptions;
  configFilePath?: string;
  args?: string[];
};

/**
 * @description Complete set of configurations for
 * authentication, the server, and any other providers.
 */
export type CombinedConfiguration = {
  auth: AuthConfiguration;
  chat: ChatConfiguration;
  email: EmailConfiguration;
  server: ServerConfiguration;
  storage: StorageConfiguration;
  oauth?: OAuthConfiguration;
};

/**
 * @description The user-provided set of options for
 * authentication and the server.
 */
export type CombinedOptions = {
  auth: AuthOptions;
  email: EmailOptions;
  server: ServerOptions;
  storage: StorageOptions;
};

export type AuthConfiguration = {
  /**
   * The JSON Web Token secret to use.
   */
  jwtSecret: string;
  /**
   * How many seconds until a magic link expires?
   */
  magicLinkExpirySeconds: number;
  /**
   * How many seconds until the JSON Web Token expires?
   */
  jwtExpirySeconds: number;
  /**
   * How many seconds until the refresh token expires?
   */
  refreshTokenExpirySeconds: number;
  /**
   * How many sessions can be active?
   */
  maxActiveSessions: number;
  /**
   * The URL to the application we are authenticating towards.
   */
  appUrl: string;
  /**
   * Custom email templates.
   */
  templates: EmailTemplateConfiguration | null | undefined;
  /**
   * For a magic link sign in attempt (email creation), must
   * the email address already exist (be invited)?
   */
  isInviteRequired: boolean;
  authMode: AuthMode;
  /**
   * Use debug mode?
   */
  debug: boolean;
};

/**
 * @description Options for configuring MikroAuth.
 */
export type AuthOptions = Partial<AuthConfiguration>;

/**
 * @description Options to configure the server exposing MikroAuth.
 */
export type ServerConfiguration = {
  /**
   * Port to listen on (defaults to PORT env var or 3000)
   */
  port: number;
  /**
   * Host to bind to (defaults to HOST env var or '127.0.0.1')
   */
  host: string;
  /**
   * Whether to use HTTPS instead of HTTP
   */
  useHttps: boolean;
  /**
   * Whether to use HTTPS instead of HTTP
   */
  useHttp2: boolean;
  /**
   * Path to SSL certificate file (required if useHttps is true)
   */
  sslCert: string;
  /**
   * Path to SSL key file (required if useHttps is true)
   */
  sslKey: string;
  /**
   * Path to SSL CA certificate(s) file (optional)
   */
  sslCa: string;
  /**
   * Use debug mode?
   */
  debug: boolean;
};

/**
 * @description Options for configuring the server running MikroAuth.
 */
export type ServerOptions = Partial<ServerConfiguration>;

export type EmailConfiguration = {
  emailSubject: string;
  user: string;
  host: string;
  password: string;
  port: number;
  secure: boolean;
  maxRetries: number;
  debug: boolean;
  // Available in MikroMail but not supported here
  //timeout?: number;
  //clientName?: string;
  //retryDelay?: number;
  //skipAuthentication?: boolean; // Skip authentication step (for test servers)
};

export type EmailOptions = Partial<EmailConfiguration>;

export type StorageConfiguration = {
  databaseDirectory: string;
  encryptionKey: string;
  /**
   * Optional custom salt for the encryption key derivation function.
   * Defaults to a legacy constant for backwards compatibility.
   * Changing this on an existing database makes current values unreadable.
   */
  encryptionSalt?: string;
  debug: boolean;
};

export type StorageOptions = Partial<StorageConfiguration>;

/**
 * @description Configuration for magic link email templates.
 * Defines the structure for text and HTML versions of authentication emails.
 */
export type EmailTemplateConfiguration = {
  textVersion: MagicLinkTemplate;
  htmlVersion: MagicLinkTemplate;
};

/**
 * @description Function that generates the text and HTML version of the email.
 * @param magicLink - The authentication link to include in the email.
 * @param expiryMinutes - The number of minutes until the link expires.
 * @returns The formatted text or HTML content for the email.
 */
export type MagicLinkTemplate = (magicLink: string, expiryMinutes: number) => string;
