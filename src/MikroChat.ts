import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { MikroID } from 'mikroid';

import type {
  AuditLogEntry,
  Channel,
  ChatConfiguration,
  Conversation,
  FileAttachment,
  Message,
  PaginationOptions,
  ServerSentEvent,
  ThreadMeta,
  User,
  UserPresence,
  UserPresenceStatus,
  Webhook
} from './interfaces';

import { GeneralStorageProvider } from './providers/GeneralStorageProvider';
import { InMemoryProvider } from './providers/InMemoryProvider';
import { deleteImages } from './imageStorage';
import { deleteFiles } from './fileStorage';

import { idConfig, idName } from './config/configDefaults';

type ChannelCreateOptions = {
  topic?: string;
  isPrivate?: boolean;
  members?: string[];
};

type ChannelUpdateOptions = ChannelCreateOptions & {
  name?: string;
};

type MessageCreateOptions = {
  images?: string[];
  attachments?: FileAttachment[];
  quotedMessageId?: string;
};

type MessageUpdateOptions = {
  content?: string;
  images?: string[];
  attachments?: FileAttachment[];
  quotedMessageId?: string;
};

type MessageSearchOptions = {
  channelId?: string;
  conversationId?: string;
  authorId?: string;
  from?: number;
  to?: number;
  limit?: number;
};

type AuditLogQuery = {
  action?: string;
  category?: string;
  from?: number;
  limit?: number;
  offset?: number;
  to?: number;
};

/**
 * @description MikroChat is a minimalistic, back-to-basics,
 * and complete chat application for those tired of expensive
 * bills, vendor lock-in, and distractions.
 */
export class MikroChat {
  private readonly config: ChatConfiguration;
  private readonly db: GeneralStorageProvider;
  private readonly id: MikroID;
  private readonly eventEmitter: EventEmitter;
  private readonly presence: Map<string, UserPresence>;
  /**
   * @description Resolves when the initial setup (admin user, general
   * channel, audit log pruning) is complete. Callers that serve traffic
   * should wait for this before accepting requests.
   */
  public readonly ready: Promise<void>;

  private readonly generalChannelName = 'General';
  private static readonly auditActions = new Set([
    'server.settings.update',
    'user.create',
    'user.remove',
    'user.role.update',
    'user.exit',
    'webhook.create',
    'webhook.delete'
  ]);

  constructor(config: ChatConfiguration, db?: GeneralStorageProvider) {
    this.config = config;
    this.db = db || new InMemoryProvider();
    this.id = new MikroID();
    this.eventEmitter = new EventEmitter();
    this.presence = new Map();
    this.eventEmitter.setMaxListeners(0); // Allow any number of event listeners

    this.ready = this.initialize();
    // Avoid unhandled rejection warnings when nothing awaits initialization yet;
    // `ready` still rejects for callers that do await it.
    this.ready.catch(() => undefined);
  }

  /**
   * @description Initialize the server with a general channel
   * and everything else needed to get started.
   */
  private async initialize(): Promise<void> {
    const id = this.config.initialUser.id;
    const userName = this.config.initialUser.userName;
    const email = this.config.initialUser.email?.trim().toLowerCase();

    if (!userName || !email)
      throw new Error(
        'Missing required data to start a new MikroChat server. Required arguments are "initialUser.userName" and "initialUser.email".'
      );

    this.id.add(idConfig);

    const adminUser = await this.getUserByEmail(email);
    let initialUserId = adminUser?.id || id;

    if (!adminUser) {
      initialUserId = id || this.id.custom(idName);

      await this.createUser({
        id: initialUserId,
        userName: userName || email.split('@')[0],
        email,
        isAdmin: true,
        createdAt: Date.now()
      });
    }

    if (this.config.initialUser.password) {
      const user = adminUser || (await this.getUserByEmail(email));
      if (user && !user.passwordHash)
        await this.setUserPassword(user.id, this.config.initialUser.password);
    }

    await this.pruneAuditLog();

    const generalChannel = await this.db.getChannelByName(this.generalChannelName);
    if (!generalChannel) {
      await this.db.createChannel({
        id: this.id.custom(idName),
        name: this.generalChannelName,
        createdAt: Date.now(),
        createdBy: initialUserId || 'system'
      });
    }

    this.scheduleMessageCleanup();
  }

  /**
   * @description Run a job to clean up messages that are
   * out of date.
   */
  private scheduleMessageCleanup(): void {
    const runEveryNrMinutes = 60;
    const cleanupInterval = 1000 * 60 * runEveryNrMinutes;
    let running = false;

    const timer = setInterval(() => {
      if (running) return;
      running = true;

      this.pruneExpiredMessages()
        .catch((error) => console.error('Message cleanup failed:', error))
        .finally(() => {
          running = false;
        });
    }, cleanupInterval);

    timer.unref?.();
  }

  /**
   * @description Remove out-of-date messages (time- and count-based retention),
   * including their thread replies and associated files/images on disk.
   */
  private async pruneExpiredMessages(): Promise<void> {
    const channels = await this.db.listChannels();

    const millisecondsPerDay = 24 * 60 * 60 * 1000;
    const cutoffTimestamp =
      this.config.messageRetentionDays > 0
        ? Date.now() - this.config.messageRetentionDays * millisecondsPerDay
        : null;

    for (const channel of channels) {
      try {
        // Time-based retention: remove expired messages
        if (cutoffTimestamp !== null) {
          const index = await this.db.getIndex(`idx:channel-msgs:${channel.id}`);

          for (const msgId of index) {
            const message = await this.db.getMessageById(msgId);
            if (!message) continue;
            if (message.createdAt < cutoffTimestamp)
              await this.deleteMessageTree(message, channel.id);
          }
        }

        // Count-based retention: trim excess messages
        const currentIndex = await this.db.getIndex(`idx:channel-msgs:${channel.id}`);
        if (
          this.config.maxMessagesPerChannel > 0 &&
          currentIndex.length > this.config.maxMessagesPerChannel
        ) {
          const excess = currentIndex.length - this.config.maxMessagesPerChannel;
          const toRemove = currentIndex.slice(0, excess);
          for (const msgId of toRemove) {
            const message = await this.db.getMessageById(msgId);
            if (message) await this.deleteMessageTree(message, channel.id);
          }
        }
      } catch (error) {
        console.error(`Failed to clean up channel ${channel.id}:`, error);
      }
    }
  }

  /**
   * @description Delete a message and its thread replies, along with
   * any attached images/files on disk. Emits DELETE_MESSAGE events.
   */
  private async deleteMessageTree(message: Message, channelId?: string): Promise<void> {
    const threadReplies = await this.db.listMessagesByThread(message.id);
    for (const reply of threadReplies) {
      this.deleteMessageAttachments(reply);
      await this.db.deleteMessage(reply.id);
    }

    this.deleteMessageAttachments(message);
    await this.db.deleteMessage(message.id);

    this.emitEvent({
      type: 'DELETE_MESSAGE',
      payload: { id: message.id, channelId: channelId ?? message.channelId }
    });
  }

  private deleteMessageAttachments(message: Message): void {
    try {
      if (message.images?.length) deleteImages(message.images);
      if (message.attachments?.length) deleteFiles(message.attachments);
    } catch (error) {
      console.error(`Failed to delete attachments for message ${message.id}:`, error);
    }
  }

  private normalizeChannelMembers(createdBy: string, members: string[] = []): string[] {
    return [...new Set([createdBy, ...members].filter(Boolean))];
  }

  private async getUserOrThrow(userId: string): Promise<User> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');
    return user;
  }

  private canAccessChannel(channel: Channel, user: User): boolean {
    if (!channel.isPrivate) return true;
    if (user.isAdmin) return true;
    if (channel.createdBy === user.id) return true;
    return Boolean(channel.members?.includes(user.id));
  }

  private async requireChannelAccess(
    channelId: string,
    userId: string
  ): Promise<{ channel: Channel; user: User }> {
    const user = await this.getUserOrThrow(userId);
    const channel = await this.db.getChannelById(channelId);
    if (!channel) throw new Error('Channel not found');
    if (!this.canAccessChannel(channel, user))
      throw new Error('You do not have access to this channel');
    return { channel, user };
  }

  private async requireMessageAccess(message: Message, userId: string): Promise<void> {
    if (message.channelId.startsWith('dm:')) {
      const conversation = await this.getConversationById(message.channelId);
      if (!conversation?.participants.includes(userId))
        throw new Error('You do not have access to this conversation');
      return;
    }

    await this.requireChannelAccess(message.channelId, userId);
  }

  /**
   * @description Apply content/image/attachment/quote updates to a message
   * object and report which attachments were removed. Shared by the
   * channel-message, direct-message and thread-reply update paths.
   */
  private async applyMessageUpdate(
    message: Message,
    content: string | undefined,
    options: MessageUpdateOptions
  ): Promise<{ removedImages: string[]; removedAttachments: FileAttachment[] }> {
    let removedImages: string[] = [];
    let removedAttachments: FileAttachment[] = [];

    if (content !== undefined) {
      message.content = content;
      message.mentions = await this.resolveMentions(content);
    }
    if (options.images) {
      const currentImages = message.images || [];
      removedImages = currentImages.filter((img) => !options.images?.includes(img));
      message.images = options.images;
    }
    if (options.attachments) {
      const currentAttachments = message.attachments || [];
      const nextFilenames = new Set(options.attachments.map((a) => a.filename));
      removedAttachments = currentAttachments.filter(
        (attachment) => !nextFilenames.has(attachment.filename)
      );
      message.attachments = options.attachments;
    }
    if (options.quotedMessageId !== undefined) message.quotedMessageId = options.quotedMessageId;
    message.updatedAt = Date.now();

    return { removedImages, removedAttachments };
  }

  private async resolveMentions(content: string): Promise<string[]> {
    const mentionNames = [...content.matchAll(/(^|[\s([{])@([a-zA-Z0-9_.-]+)/g)].map((match) =>
      match[2].toLowerCase()
    );

    if (mentionNames.length === 0) return [];

    const users = await this.db.listUsers();
    const mentionedIds = new Set<string>();

    for (const name of mentionNames) {
      if (name === 'channel' || name === 'here') {
        mentionedIds.add(`@${name}`);
        continue;
      }

      const user = users.find((u) => u.userName.toLowerCase() === name);
      if (user) mentionedIds.add(user.id);
    }

    return [...mentionedIds];
  }

  private async recordAudit(
    action: string,
    actorId: string | undefined,
    targetType: string,
    targetId?: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    if (!MikroChat.auditActions.has(action)) return;

    const entry: AuditLogEntry = {
      id: this.id.custom(idName),
      action,
      actorId,
      targetType,
      targetId,
      metadata,
      createdAt: Date.now()
    };

    await this.db.createAuditLogEntry(entry);
  }

  private static filterAuditEntries(entries: AuditLogEntry[]): AuditLogEntry[] {
    return entries.filter((entry) => MikroChat.auditActions.has(entry.action));
  }

  private static getAuditCategory(entry: AuditLogEntry): 'server' | 'user' {
    return entry.targetType === 'user' ? 'user' : 'server';
  }

  private async pruneAuditLog(): Promise<void> {
    const entries = await this.db.listAuditLog();
    const staleEntries = entries.filter((entry) => !MikroChat.auditActions.has(entry.action));

    for (const entry of staleEntries) {
      await this.db.deleteAuditLogEntry(entry.id);
    }
  }

  ////////////////////////////
  // Database proxy methods //
  ////////////////////////////

  public async getServerSettings() {
    return await this.db.getServerSettings();
  }

  public async updateServerSettings(settings: { name: string }, actorId?: string) {
    await this.db.updateServerSettings(settings);

    await this.recordAudit('server.settings.update', actorId, 'server');

    this.emitEvent({
      type: 'UPDATE_SERVER_SETTINGS',
      payload: { name: settings.name }
    });
  }

  public async getMessageById(id: string) {
    return await this.db.getMessageById(id);
  }

  public async listUsers() {
    return await this.db.listUsers();
  }

  public async getUserById(id: string) {
    return await this.db.getUserById(id);
  }

  public async getUserByEmail(email: string) {
    return await this.db.getUserByEmail(email);
  }

  public async createUser(user: User) {
    return await this.db.createUser(user);
  }

  public async deleteUser(id: string): Promise<void> {
    await this.db.deleteUser(id);
  }

  /////////////////////
  // User management //
  /////////////////////

  /**
   * @description Adds a new user to the server.
   *
   * The `force` option is used when creating users out-of-context
   * of the web application, such as directly on the server.
   */
  public async addUser(email: string, addedBy = '', isAdmin = false, force = false): Promise<User> {
    const normalizedEmail = email.trim().toLowerCase();
    const adminUser = await this.getUserById(addedBy);

    if (!force && !adminUser) throw new Error('User not found');

    if (!force && isAdmin && !adminUser?.isAdmin)
      throw new Error('Only administrators can add admin users');

    if (!force && !adminUser?.isAdmin) throw new Error('Only administrators can add users');

    const existingUser = await this.getUserByEmail(normalizedEmail);
    if (existingUser) throw new Error('User with this email already exists');

    const id = this.id.custom(idName);

    const user: User = {
      id,
      userName: normalizedEmail.split('@')[0],
      email: normalizedEmail,
      isAdmin,
      createdAt: Date.now(),
      addedBy: addedBy ? addedBy : id // Will be own ID when a user is created without prior invitation ("self-invite")
    };

    await this.createUser(user);
    await this.recordAudit('user.create', addedBy || undefined, 'user', user.id, {
      email: user.email,
      isAdmin: user.isAdmin
    });

    this.emitEvent({
      type: 'NEW_USER',
      payload: {
        id: user.id,
        userName: user.userName,
        email: user.email,
        isAdmin: user.isAdmin
      }
    });

    return user;
  }

  /**
   * @description Removes a user from the server.
   */
  public async removeUser(userId: string, requestedBy: string): Promise<void> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const requester = await this.getUserById(requestedBy);
    if (!requester) throw new Error('Requester not found');

    if (!requester.isAdmin) throw new Error('Only administrators can remove users');

    if (user.isAdmin) {
      const admins = (await this.listUsers()).filter((u: User) => u.isAdmin);
      if (admins.length <= 1) throw new Error('Cannot remove the last administrator');
    }

    await this.deleteUser(userId);
    await this.recordAudit('user.remove', requestedBy, 'user', userId, {
      email: user.email
    });

    this.emitEvent({
      type: 'REMOVE_USER',
      payload: { id: userId, email: user.email }
    });
  }

  /**
   * @description Update a user's admin status.
   */
  public async updateUserRole(
    userId: string,
    requestedBy: string,
    isAdmin: boolean
  ): Promise<User> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const requester = await this.getUserById(requestedBy);
    if (!requester) throw new Error('Requester not found');

    if (!requester.isAdmin) throw new Error('Only administrators can update user roles');

    if (user.isAdmin && !isAdmin) {
      const admins = (await this.listUsers()).filter((u: User) => u.isAdmin);
      if (admins.length <= 1) throw new Error('Cannot remove the last administrator');
    }

    if (user.isAdmin === isAdmin) return user;

    const updatedUser = { ...user, isAdmin };
    await this.createUser(updatedUser);
    await this.recordAudit('user.role.update', requestedBy, 'user', userId, {
      isAdmin
    });

    this.emitEvent({
      type: 'UPDATE_USER',
      payload: {
        id: userId,
        userName: updatedUser.userName,
        isAdmin: updatedUser.isAdmin
      }
    });

    return updatedUser;
  }

  /**
   * @description Handles a user exiting the server (self-removal).
   */
  public async exitUser(userId: string): Promise<void> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    await this.deleteUser(userId);
    await this.recordAudit('user.exit', userId, 'user', userId);

    this.emitEvent({
      type: 'USER_EXIT',
      payload: { id: userId, userName: user.userName }
    });
  }

  /**
   * @description Update a user's display name.
   */
  public async updateUserName(userId: string, newUserName: string): Promise<User> {
    const trimmed = newUserName.trim();
    if (!trimmed) throw new Error('User name cannot be empty');

    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const existing = await this.db.getUserByUsername(trimmed);
    if (existing && existing.id !== userId) throw new Error('User name is already taken');

    const updatedUser = { ...user, userName: trimmed };
    await this.createUser(updatedUser);

    this.emitEvent({
      type: 'UPDATE_USER',
      payload: { id: userId, userName: trimmed, isAdmin: updatedUser.isAdmin }
    });

    return updatedUser;
  }

  //////////////////////
  // Password methods //
  //////////////////////

  private static readonly MIN_PASSWORD_LENGTH = 8;

  private async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16).toString('hex');
    const hash = await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 64, (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      });
    });
    return `${salt}:${hash.toString('hex')}`;
  }

  private async verifyPasswordHash(password: string, stored: string): Promise<boolean> {
    const [salt, hash] = stored.split(':');
    if (!salt || !hash) return false;

    const hashBuffer = Buffer.from(hash, 'hex');
    if (hashBuffer.length !== 64) return false;

    const derivedKey = await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 64, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    return timingSafeEqual(hashBuffer, derivedKey);
  }

  /**
   * @description Set or update a user's password.
   */
  public async setUserPassword(userId: string, password: string): Promise<void> {
    if (password.length < MikroChat.MIN_PASSWORD_LENGTH)
      throw new Error(`Password must be at least ${MikroChat.MIN_PASSWORD_LENGTH} characters`);

    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const passwordHash = await this.hashPassword(password);
    await this.db.createUser({ ...user, passwordHash });
  }

  /**
   * @description Verify a user's password and return the user on success.
   */
  public async verifyUserPassword(email: string, password: string): Promise<User> {
    const user = await this.getUserByEmail(email);
    if (!user || !user.passwordHash) throw new Error('Invalid credentials');

    const valid = await this.verifyPasswordHash(password, user.passwordHash);
    if (!valid) throw new Error('Invalid credentials');

    return user;
  }

  /**
   * @description Strip sensitive fields from a user object before returning to clients.
   */
  public static sanitizeUser(user: User): Omit<User, 'passwordHash'> {
    const { passwordHash: _, ...safe } = user;
    return safe;
  }

  /////////////////////
  // Channel methods //
  /////////////////////

  /**
   * @description Create a new channel on the server.
   */
  public async createChannel(
    name: string,
    createdBy: string,
    options: ChannelCreateOptions = {}
  ): Promise<Channel> {
    const existingChannel = await this.db.getChannelByName(name);
    if (existingChannel) throw new Error(`Channel with name "${name}" already exists`);

    const creator = await this.getUserById(createdBy);
    if (!creator) throw new Error('User not found');

    const channel: Channel = {
      id: this.id.custom(idName),
      name,
      topic: options.topic,
      isPrivate: options.isPrivate || false,
      members: options.isPrivate
        ? this.normalizeChannelMembers(createdBy, options.members)
        : undefined,
      createdAt: Date.now(),
      createdBy
    };

    await this.db.createChannel(channel);

    this.emitEvent({
      type: 'NEW_CHANNEL',
      payload: channel
    });

    return channel;
  }

  /**
   * @description Update a channel on the server.
   */
  public async updateChannel(
    id: string,
    nameOrOptions: string | ChannelUpdateOptions,
    userId: string
  ): Promise<Channel> {
    const channel = await this.db.getChannelById(id);
    if (!channel) throw new Error('Channel not found');

    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    if (channel.createdBy !== userId && !user.isAdmin)
      throw new Error('You can only edit channels you created');

    const options = typeof nameOrOptions === 'string' ? { name: nameOrOptions } : nameOrOptions;

    if (
      options.name &&
      channel.name.toLowerCase() === this.generalChannelName.toLowerCase()
    )
      throw new Error(`The ${this.generalChannelName} channel cannot be renamed`);

    // Check if another channel with the new name already exists
    if (options.name) {
      const channelWithSameName = await this.db.getChannelByName(options.name);
      if (channelWithSameName && channelWithSameName.id !== id)
        throw new Error(`Channel with name "${options.name}" already exists`);

      channel.name = options.name;
    }

    if (typeof options.topic === 'string') channel.topic = options.topic;

    if (typeof options.isPrivate === 'boolean') channel.isPrivate = options.isPrivate;

    if (channel.isPrivate) {
      channel.members = this.normalizeChannelMembers(
        channel.createdBy || userId,
        options.members || channel.members || []
      );
    } else {
      delete channel.members;
    }

    channel.updatedAt = Date.now();

    await this.db.updateChannel(channel);

    this.emitEvent({
      type: 'UPDATE_CHANNEL',
      payload: channel
    });

    return channel;
  }

  /**
   * @description Delete a channel on the server.
   */
  public async deleteChannel(id: string, userId: string): Promise<void> {
    const channel = await this.db.getChannelById(id);
    if (!channel) throw new Error('Channel not found');

    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    if (channel.createdBy !== userId && !user.isAdmin)
      throw new Error('You can only delete channels you created');

    if (channel.name.toLowerCase() === this.generalChannelName.toLowerCase())
      throw new Error('The General channel cannot be deleted');

    const messages = await this.db.listMessagesByChannel(id);
    for (const message of messages) {
      await this.deleteMessageTree(message, id);
    }

    const webhooks = await this.db.listWebhooksByChannel(id);
    for (const webhook of webhooks) {
      await this.db.deleteWebhook(webhook.id);
    }

    await this.db.deleteChannel(id);

    this.emitEvent({
      type: 'DELETE_CHANNEL',
      payload: channel
    });
  }

  /**
   * @description List all channels on the server.
   */
  public async listChannels(): Promise<Channel[]> {
    return await this.db.listChannels();
  }

  /**
   * @description List channels visible to a specific user.
   */
  public async listChannelsForUser(userId: string): Promise<Channel[]> {
    const user = await this.getUserOrThrow(userId);
    const channels = await this.db.listChannels();
    return channels.filter((channel) => this.canAccessChannel(channel, user));
  }

  public async canUserAccessChannel(channelId: string, userId: string): Promise<boolean> {
    try {
      await this.requireChannelAccess(channelId, userId);
      return true;
    } catch {
      return false;
    }
  }

  /////////////////////
  // Message methods //
  /////////////////////

  /**
   * @description Create a new message.
   */
  public async createMessage(
    content: string,
    authorId: string,
    channelId: string,
    imagesOrOptions: string[] | MessageCreateOptions = []
  ): Promise<Message> {
    const user = await this.getUserById(authorId);
    if (!user) throw new Error('Author not found');

    await this.requireChannelAccess(channelId, authorId);

    const options = Array.isArray(imagesOrOptions) ? { images: imagesOrOptions } : imagesOrOptions;

    const now = Date.now();
    const messageContent = content || '';

    const message: Message = {
      id: this.id.custom(idName),
      author: {
        id: authorId,
        userName: user.userName
      },
      images: options.images || [],
      attachments: options.attachments || [],
      quotedMessageId: options.quotedMessageId,
      mentions: await this.resolveMentions(messageContent),
      content: messageContent,
      channelId,
      createdAt: now,
      updatedAt: now,
      reactions: {}
    };

    await this.db.createMessage(message);

    this.emitEvent({
      type: 'NEW_MESSAGE',
      payload: message
    });

    return message;
  }

  /**
   * @description Update an existing message.
   */
  public async updateMessage(
    id: string,
    userId: string,
    content?: string,
    imagesOrOptions?: string[] | MessageUpdateOptions
  ): Promise<{
    message: Message;
    removedImages: string[];
    removedAttachments: FileAttachment[];
  }> {
    const message = await this.getMessageById(id);
    if (!message) throw new Error('Message not found');

    if (message.author.id !== userId) throw new Error('You can only edit your own messages');

    if (!message.channelId.startsWith('dm:'))
      await this.requireChannelAccess(message.channelId, userId);

    const options = Array.isArray(imagesOrOptions)
      ? { images: imagesOrOptions }
      : imagesOrOptions || {};

    const { removedImages, removedAttachments } = await this.applyMessageUpdate(
      message,
      content,
      options
    );

    await this.db.updateMessage(message);

    this.emitEvent({
      type: 'UPDATE_MESSAGE',
      payload: message
    });

    return { message, removedImages, removedAttachments };
  }

  /**
   * @description Delete an existing message.
   */
  public async deleteMessage(id: string, userId: string): Promise<void> {
    const message = await this.getMessageById(id);
    if (!message) throw new Error('Message not found');

    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    // Only allow deletion by the author or an admin
    if (message.author.id !== userId && !user.isAdmin)
      throw new Error('You can only delete your own messages');

    if (!message.channelId.startsWith('dm:'))
      await this.requireChannelAccess(message.channelId, userId);

    // Cascade-delete thread replies when parent is deleted
    if (message.threadMeta && message.threadMeta.replyCount > 0) {
      const threadReplies = await this.db.listMessagesByThread(id);
      for (const reply of threadReplies) {
        this.deleteMessageAttachments(reply);
        await this.db.deleteMessage(reply.id);
      }
    }

    await this.db.deleteMessage(id);

    this.emitEvent({
      type: 'DELETE_MESSAGE',
      payload: { id, channelId: message.channelId }
    });
  }

  /**
   * @description Get all message in a given channel.
   */
  public async getMessagesByChannel(
    channelId: string,
    options?: PaginationOptions,
    userId?: string
  ): Promise<Message[]> {
    if (userId) await this.requireChannelAccess(channelId, userId);
    return await this.db.listMessagesByChannel(channelId, options);
  }

  /**
   * @description Search visible channel and direct messages.
   */
  public async searchMessages(
    userId: string,
    query: string,
    options: MessageSearchOptions = {}
  ): Promise<Message[]> {
    const user = await this.getUserOrThrow(userId);
    const searchTerm = query.trim().toLowerCase();
    if (!searchTerm) return [];

    const messages = await this.db.listMessages();
    const channels = await this.db.listChannels();
    const channelMap = new Map(channels.map((channel) => [channel.id, channel]));
    const conversations = await this.db.listConversationsForUser(userId);
    const conversationIds = new Set(conversations.map((conv) => conv.id));

    const visibleMessages = messages.filter((message) => {
      if (options.channelId && message.channelId !== options.channelId) return false;
      if (options.conversationId && message.channelId !== options.conversationId) return false;
      if (options.authorId && message.author.id !== options.authorId) return false;
      if (options.from && message.createdAt < options.from) return false;
      if (options.to && message.createdAt > options.to) return false;

      if (message.channelId.startsWith('dm:')) {
        if (!conversationIds.has(message.channelId)) return false;
      } else {
        const channel = channelMap.get(message.channelId);
        if (!channel || !this.canAccessChannel(channel, user)) return false;
      }

      const attachmentText = (message.attachments || [])
        .map((attachment) => attachment.originalName)
        .join(' ');
      const haystack =
        `${message.content} ${message.author.userName} ${attachmentText}`.toLowerCase();
      return haystack.includes(searchTerm);
    });

    return visibleMessages.sort((a, b) => b.createdAt - a.createdAt).slice(0, options.limit || 50);
  }

  public async pinMessage(messageId: string, userId: string): Promise<Message> {
    const message = await this.getMessageById(messageId);
    if (!message) throw new Error('Message not found');
    if (message.channelId.startsWith('dm:'))
      throw new Error('Direct messages cannot be pinned yet');

    const { channel } = await this.requireChannelAccess(message.channelId, userId);

    const pinnedMessageIds = new Set(channel.pinnedMessageIds || []);
    pinnedMessageIds.add(message.id);
    channel.pinnedMessageIds = [...pinnedMessageIds];
    channel.updatedAt = Date.now();

    message.pinnedAt = Date.now();
    message.updatedAt = message.pinnedAt;

    await this.db.updateMessage(message);
    await this.db.updateChannel(channel);

    this.emitEvent({ type: 'UPDATE_MESSAGE', payload: message });
    this.emitEvent({ type: 'UPDATE_CHANNEL', payload: channel });

    return message;
  }

  public async unpinMessage(messageId: string, userId: string): Promise<Message> {
    const message = await this.getMessageById(messageId);
    if (!message) throw new Error('Message not found');
    if (message.channelId.startsWith('dm:'))
      throw new Error('Direct messages cannot be pinned yet');

    const { channel } = await this.requireChannelAccess(message.channelId, userId);

    channel.pinnedMessageIds = (channel.pinnedMessageIds || []).filter((id) => id !== message.id);
    channel.updatedAt = Date.now();

    delete message.pinnedAt;
    message.updatedAt = Date.now();

    await this.db.updateMessage(message);
    await this.db.updateChannel(channel);

    this.emitEvent({ type: 'UPDATE_MESSAGE', payload: message });
    this.emitEvent({ type: 'UPDATE_CHANNEL', payload: channel });

    return message;
  }

  public async listPinnedMessages(channelId: string, userId: string): Promise<Message[]> {
    const { channel } = await this.requireChannelAccess(channelId, userId);
    const messages: Message[] = [];

    for (const messageId of channel.pinnedMessageIds || []) {
      const message = await this.getMessageById(messageId);
      if (message) messages.push(message);
    }

    return messages.sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
  }

  /**
   * @description Resolve the message that references a given file (image or
   * attachment) for a user, or return null when no such message exists.
   * Access is enforced the same way as for regular message reads.
   * Uses the maintained `file:` index with a legacy full-scan fallback.
   */
  private async getAccessibleMessageForFile(
    filename: string,
    userId: string
  ): Promise<Message | null> {
    const referencesFile = (message: Message) =>
      message.attachments?.some((item) => item.filename === filename) ||
      Boolean(message.images?.includes(filename));

    const messageId = await this.db.getMessageIdForFile(filename);
    if (messageId) {
      const message = await this.getMessageById(messageId);
      if (message && referencesFile(message)) {
        await this.requireMessageAccess(message, userId);
        return message;
      }
    }

    const messages = await this.db.listMessages();
    for (const message of messages) {
      if (!referencesFile(message)) continue;
      await this.requireMessageAccess(message, userId);
      return message;
    }

    return null;
  }

  public async getAttachmentForUser(
    filename: string,
    userId: string
  ): Promise<FileAttachment | null> {
    try {
      const message = await this.getAccessibleMessageForFile(filename, userId);
      return message?.attachments?.find((item) => item.filename === filename) || null;
    } catch {
      // Do not leak existence of files the user cannot access
      return null;
    }
  }

  /**
   * @description Check that an image file is referenced by a message the
   * user can access. Returns true when access is granted, false otherwise
   * (including when the file does not exist — avoid leaking existence).
   */
  public async canUserAccessImage(filename: string, userId: string): Promise<boolean> {
    try {
      const message = await this.getAccessibleMessageForFile(filename, userId);
      return Boolean(message?.images?.includes(filename));
    } catch {
      return false;
    }
  }

  //////////////////////
  // Reaction methods //
  //////////////////////

  /**
   * @description Add a reaction to a message.
   */
  public async addReaction(messageId: string, userId: string, reaction: string): Promise<Message> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const message = await this.getMessageById(messageId);
    if (!message) throw new Error('Message not found');
    await this.requireMessageAccess(message, userId);

    if (message.reactions?.[userId]?.includes(reaction)) return message;

    const updatedMessage = await this.db.addReaction(messageId, userId, reaction);

    if (!updatedMessage) throw new Error('Failed to add reaction');

    this.emitEvent({
      type: 'NEW_REACTION',
      payload: { messageId, userId, reaction }
    });

    return updatedMessage;
  }

  /**
   * @description Remove a reaction from a message.
   */
  public async removeReaction(
    messageId: string,
    userId: string,
    reaction: string
  ): Promise<Message> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const message = await this.getMessageById(messageId);
    if (!message) throw new Error('Message not found');
    await this.requireMessageAccess(message, userId);

    if (!message.reactions?.[userId]?.includes(reaction)) return message;

    const updatedMessage = await this.db.removeReaction(messageId, userId, reaction);
    if (!updatedMessage) throw new Error('Failed to remove reaction');

    this.emitEvent({
      type: 'DELETE_REACTION',
      payload: { messageId, userId, reaction }
    });

    return updatedMessage;
  }

  //////////////////////////
  // Conversation methods //
  //////////////////////////

  /**
   * @description Get or create a conversation between two users.
   */
  public async getOrCreateConversation(
    userId1: string,
    userId2: string
  ): Promise<{ conversation: Conversation; isNew: boolean }> {
    if (userId1 === userId2) throw new Error('Cannot create a conversation with yourself');

    const user1 = await this.getUserById(userId1);
    if (!user1) throw new Error('User not found');

    const user2 = await this.getUserById(userId2);
    if (!user2) throw new Error('Target user not found');

    const existing = await this.db.getConversationByParticipants(userId1, userId2);
    if (existing) return { conversation: existing, isNew: false };

    const conversationId = GeneralStorageProvider.generateConversationId(userId1, userId2);

    const conversation: Conversation = {
      id: conversationId,
      participants: [userId1, userId2].sort() as [string, string],
      createdAt: Date.now()
    };

    await this.db.createConversation(conversation);

    this.emitEvent({
      type: 'NEW_CONVERSATION',
      payload: conversation
    });

    return { conversation, isNew: true };
  }

  /**
   * @description Get a conversation by ID.
   */
  public async getConversationById(id: string): Promise<Conversation | null> {
    return await this.db.getConversationById(id);
  }

  /**
   * @description List all conversations for a user.
   */
  public async listConversationsForUser(userId: string): Promise<Conversation[]> {
    return await this.db.listConversationsForUser(userId);
  }

  /**
   * @description Create a direct message in a conversation.
   */
  public async createDirectMessage(
    content: string,
    authorId: string,
    conversationId: string,
    imagesOrOptions: string[] | MessageCreateOptions = []
  ): Promise<Message> {
    const user = await this.getUserById(authorId);
    if (!user) throw new Error('Author not found');

    const conversation = await this.getConversationById(conversationId);
    if (!conversation) throw new Error('Conversation not found');

    if (!conversation.participants.includes(authorId))
      throw new Error('You are not a participant in this conversation');

    const options = Array.isArray(imagesOrOptions) ? { images: imagesOrOptions } : imagesOrOptions;
    const now = Date.now();
    const messageContent = content || '';

    const message: Message = {
      id: this.id.custom(idName),
      author: {
        id: authorId,
        userName: user.userName
      },
      images: options.images || [],
      attachments: options.attachments || [],
      quotedMessageId: options.quotedMessageId,
      mentions: await this.resolveMentions(messageContent),
      content: messageContent,
      channelId: conversationId, // Reuse channelId for conversation ID
      createdAt: now,
      updatedAt: now,
      reactions: {}
    };

    await this.db.createMessage(message);

    // Update conversation's lastMessageAt
    conversation.lastMessageAt = now;
    conversation.updatedAt = now;
    await this.db.updateConversation(conversation);

    this.emitEvent({
      type: 'NEW_DM_MESSAGE',
      payload: { ...message, participants: conversation.participants }
    });

    return message;
  }

  /**
   * @description Get all messages in a conversation.
   */
  public async getMessagesByConversation(
    conversationId: string,
    options?: PaginationOptions
  ): Promise<Message[]> {
    return await this.db.listMessagesByConversation(conversationId, options);
  }

  /**
   * @description Update a direct message.
   */
  public async updateDirectMessage(
    id: string,
    userId: string,
    content?: string,
    imagesOrOptions?: string[] | MessageUpdateOptions
  ): Promise<{
    message: Message;
    removedImages: string[];
    removedAttachments: FileAttachment[];
  }> {
    const message = await this.getMessageById(id);
    if (!message) throw new Error('Message not found');

    // Verify it's a DM (channelId starts with 'dm:')
    if (!message.channelId.startsWith('dm:')) throw new Error('Message is not a direct message');

    if (message.author.id !== userId) throw new Error('You can only edit your own messages');

    const options = Array.isArray(imagesOrOptions)
      ? { images: imagesOrOptions }
      : imagesOrOptions || {};

    const { removedImages, removedAttachments } = await this.applyMessageUpdate(
      message,
      content,
      options
    );

    await this.db.updateMessage(message);

    const conversation = await this.getConversationById(message.channelId);
    const participants = conversation?.participants || [userId, ''];

    this.emitEvent({
      type: 'UPDATE_DM_MESSAGE',
      payload: { ...message, participants }
    });

    return { message, removedImages, removedAttachments };
  }

  /**
   * @description Delete a direct message.
   * Note: Only the author can delete DM messages (no admin override for privacy).
   */
  public async deleteDirectMessage(id: string, userId: string): Promise<void> {
    const message = await this.getMessageById(id);
    if (!message) throw new Error('Message not found');

    // Verify it's a DM (channelId starts with 'dm:')
    if (!message.channelId.startsWith('dm:')) throw new Error('Message is not a direct message');

    // Only the author can delete DM messages (privacy)
    if (message.author.id !== userId) throw new Error('You can only delete your own messages');

    const conversation = await this.getConversationById(message.channelId);
    const participants = conversation?.participants || [userId, ''];

    await this.db.deleteMessage(id);

    this.emitEvent({
      type: 'DELETE_DM_MESSAGE',
      payload: { id, conversationId: message.channelId, participants }
    });
  }

  ////////////////////
  // Thread methods //
  ////////////////////

  /**
   * @description Create a reply in a thread. If this is the first reply,
   * it effectively starts the thread on the parent message.
   */
  public async createThreadReply(
    content: string,
    authorId: string,
    parentMessageId: string,
    imagesOrOptions: string[] | MessageCreateOptions = []
  ): Promise<{ reply: Message; parentMessage: Message }> {
    const user = await this.getUserById(authorId);
    if (!user) throw new Error('Author not found');

    const parentMessage = await this.getMessageById(parentMessageId);
    if (!parentMessage) throw new Error('Parent message not found');

    if (parentMessage.threadId) throw new Error('Cannot create a thread on a thread reply');

    if (!parentMessage.channelId.startsWith('dm:'))
      await this.requireChannelAccess(parentMessage.channelId, authorId);

    const options = Array.isArray(imagesOrOptions) ? { images: imagesOrOptions } : imagesOrOptions;

    const now = Date.now();
    const messageContent = content || '';

    const reply: Message = {
      id: this.id.custom(idName),
      author: {
        id: authorId,
        userName: user.userName
      },
      images: options.images || [],
      attachments: options.attachments || [],
      quotedMessageId: options.quotedMessageId,
      mentions: await this.resolveMentions(messageContent),
      content: messageContent,
      channelId: parentMessage.channelId,
      threadId: parentMessageId,
      createdAt: now,
      updatedAt: now,
      reactions: {}
    };

    await this.db.createMessage(reply);

    const threadReplies = await this.db.listMessagesByThread(parentMessageId);
    const participants = [...new Set(threadReplies.map((r) => r.author.id))];

    parentMessage.threadMeta = {
      replyCount: threadReplies.length,
      lastReplyAt: now,
      lastReplyBy: {
        id: authorId,
        userName: user.userName
      },
      participants
    };
    parentMessage.updatedAt = now;

    await this.db.updateMessage(parentMessage);

    this.emitEvent({
      type: 'NEW_THREAD_REPLY',
      payload: {
        parentMessageId,
        channelId: parentMessage.channelId,
        reply,
        threadMeta: parentMessage.threadMeta
      }
    });

    return { reply, parentMessage };
  }

  /**
   * @description Get all replies in a thread.
   */
  public async getThreadReplies(
    parentMessageId: string,
    options?: PaginationOptions,
    userId?: string
  ): Promise<Message[]> {
    if (userId) {
      const parentMessage = await this.getMessageById(parentMessageId);
      if (!parentMessage) throw new Error('Parent message not found');
      if (!parentMessage.channelId.startsWith('dm:'))
        await this.requireChannelAccess(parentMessage.channelId, userId);
    }
    return await this.db.listMessagesByThread(parentMessageId, options);
  }

  /**
   * @description Update a thread reply message.
   */
  public async updateThreadReply(
    id: string,
    userId: string,
    content?: string,
    imagesOrOptions?: string[] | MessageUpdateOptions
  ): Promise<{
    message: Message;
    removedImages: string[];
    removedAttachments: FileAttachment[];
  }> {
    const message = await this.getMessageById(id);
    if (!message) throw new Error('Message not found');

    if (!message.threadId) throw new Error('Message is not a thread reply');

    if (message.author.id !== userId) throw new Error('You can only edit your own messages');

    if (!message.channelId.startsWith('dm:'))
      await this.requireChannelAccess(message.channelId, userId);

    const options = Array.isArray(imagesOrOptions)
      ? { images: imagesOrOptions }
      : imagesOrOptions || {};

    const { removedImages, removedAttachments } = await this.applyMessageUpdate(
      message,
      content,
      options
    );

    await this.db.updateMessage(message);

    this.emitEvent({
      type: 'UPDATE_THREAD_REPLY',
      payload: message
    });

    return { message, removedImages, removedAttachments };
  }

  /**
   * @description Delete a thread reply. Updates the parent's threadMeta.
   */
  public async deleteThreadReply(id: string, userId: string): Promise<void> {
    const message = await this.getMessageById(id);
    if (!message) throw new Error('Message not found');

    if (!message.threadId) throw new Error('Message is not a thread reply');

    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    if (message.author.id !== userId && !user.isAdmin)
      throw new Error('You can only delete your own messages');

    if (!message.channelId.startsWith('dm:'))
      await this.requireChannelAccess(message.channelId, userId);

    const parentMessageId = message.threadId;
    await this.db.deleteMessage(id);

    const parentMessage = await this.getMessageById(parentMessageId);
    let threadMeta: ThreadMeta | null = null;

    if (parentMessage) {
      const remainingReplies = await this.db.listMessagesByThread(parentMessageId);

      if (remainingReplies.length === 0) {
        delete parentMessage.threadMeta;
      } else {
        const lastReply = remainingReplies[remainingReplies.length - 1];
        const participants = [...new Set(remainingReplies.map((r) => r.author.id))];

        parentMessage.threadMeta = {
          replyCount: remainingReplies.length,
          lastReplyAt: lastReply.createdAt,
          lastReplyBy: lastReply.author,
          participants
        };
      }
      parentMessage.updatedAt = Date.now();
      await this.db.updateMessage(parentMessage);
      threadMeta = parentMessage.threadMeta || null;
    }

    this.emitEvent({
      type: 'DELETE_THREAD_REPLY',
      payload: {
        id,
        threadId: parentMessageId,
        channelId: message.channelId,
        threadMeta
      }
    });
  }

  /////////////////////
  // Webhook methods //
  /////////////////////

  /**
   * @description Create a new webhook for a channel. Admin only.
   */
  public async createWebhook(name: string, channelId: string, createdBy: string): Promise<Webhook> {
    const user = await this.getUserById(createdBy);
    if (!user) throw new Error('User not found');
    if (!user.isAdmin) throw new Error('Only administrators can create webhooks');

    const channel = await this.db.getChannelById(channelId);
    if (!channel) throw new Error('Channel not found');

    const webhook: Webhook = {
      id: this.id.custom(idName),
      name,
      channelId,
      token: randomBytes(32).toString('hex'),
      createdAt: Date.now(),
      createdBy
    };

    await this.db.createWebhook(webhook);
    await this.recordAudit('webhook.create', createdBy, 'webhook', webhook.id, {
      name: webhook.name,
      channelId: webhook.channelId
    });

    this.emitEvent({
      type: 'NEW_WEBHOOK',
      payload: {
        id: webhook.id,
        name: webhook.name,
        channelId: webhook.channelId
      }
    });

    return webhook;
  }

  /**
   * @description Delete a webhook. Admin only.
   */
  public async deleteWebhook(webhookId: string, userId: string): Promise<void> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');
    if (!user.isAdmin) throw new Error('Only administrators can delete webhooks');

    const webhook = await this.db.getWebhookById(webhookId);
    if (!webhook) throw new Error('Webhook not found');

    await this.db.deleteWebhook(webhookId);
    await this.recordAudit('webhook.delete', userId, 'webhook', webhookId, {
      channelId: webhook.channelId
    });

    this.emitEvent({
      type: 'DELETE_WEBHOOK',
      payload: { id: webhookId, channelId: webhook.channelId }
    });
  }

  /**
   * @description List all webhooks. Admin only.
   */
  public async listWebhooks(userId: string): Promise<Webhook[]> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');
    if (!user.isAdmin) throw new Error('Only administrators can list webhooks');

    return await this.db.listWebhooks();
  }

  /**
   * @description Get a webhook by its ID.
   */
  public async getWebhookById(id: string): Promise<Webhook | null> {
    return await this.db.getWebhookById(id);
  }

  /**
   * @description Get a webhook by its token. Used for authentication.
   */
  public async getWebhookByToken(token: string): Promise<Webhook | null> {
    return await this.db.getWebhookByToken(token);
  }

  /**
   * @description Send a message as a webhook bot.
   */
  public async createWebhookMessage(content: string, webhook: Webhook): Promise<Message> {
    const channel = await this.db.getChannelById(webhook.channelId);
    if (!channel) throw new Error('Channel not found');

    const now = Date.now();

    const message: Message = {
      id: this.id.custom(idName),
      author: {
        id: `webhook:${webhook.id}`,
        userName: webhook.name,
        isBot: true
      },
      content,
      mentions: await this.resolveMentions(content),
      channelId: webhook.channelId,
      createdAt: now,
      updatedAt: now,
      reactions: {}
    };

    await this.db.createMessage(message);

    this.emitEvent({
      type: 'NEW_MESSAGE',
      payload: message
    });

    return message;
  }

  ////////////////////////
  // Admin and presence //
  ////////////////////////

  public async listAuditLog(userId: string, limit = 100): Promise<AuditLogEntry[]> {
    const user = await this.getUserOrThrow(userId);
    if (!user.isAdmin) throw new Error('Only administrators can view the audit log');

    return MikroChat.filterAuditEntries(await this.db.listAuditLog()).slice(0, limit);
  }

  public async queryAuditLog(userId: string, query: AuditLogQuery = {}) {
    const user = await this.getUserOrThrow(userId);
    if (!user.isAdmin) throw new Error('Only administrators can view the audit log');

    const allEntries = MikroChat.filterAuditEntries(await this.db.listAuditLog());
    const actions = [...new Set(allEntries.map((entry) => MikroChat.getAuditCategory(entry)))].sort();
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const offset = Math.max(query.offset ?? 0, 0);

    let entries = allEntries;
    if (query.action) entries = entries.filter((entry) => entry.action === query.action);
    if (query.category === 'server')
      entries = entries.filter((entry) => MikroChat.getAuditCategory(entry) === 'server');
    if (query.category === 'user')
      entries = entries.filter((entry) => MikroChat.getAuditCategory(entry) === 'user');
    if (typeof query.from === 'number')
      entries = entries.filter((entry) => entry.createdAt >= Number(query.from));
    if (typeof query.to === 'number')
      entries = entries.filter((entry) => entry.createdAt <= Number(query.to));

    const total = entries.length;
    const pagedEntries = entries.slice(offset, offset + limit);

    return {
      actions,
      entries: pagedEntries,
      hasMore: offset + limit < total,
      limit,
      offset,
      total
    };
  }

  public async exportData(userId: string) {
    const user = await this.getUserOrThrow(userId);
    if (!user.isAdmin) throw new Error('Only administrators can export data');

    const webhooks = await this.db.listWebhooks();

    return {
      exportedAt: Date.now(),
      users: (await this.db.listUsers()).map(MikroChat.sanitizeUser),
      channels: await this.db.listChannels(),
      messages: await this.db.listMessages(),
      conversations: await this.db.listConversations(),
      serverSettings: await this.db.getServerSettings(),
      webhooks: webhooks.map(({ token: _, ...webhook }) => webhook),
      auditLog: MikroChat.filterAuditEntries(await this.db.listAuditLog())
    };
  }

  public async setUserPresence(userId: string, status: UserPresenceStatus): Promise<UserPresence> {
    const user = await this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const presence: UserPresence = {
      userId,
      status,
      lastSeen: Date.now()
    };

    this.presence.set(userId, presence);
    this.emitEvent({ type: 'PRESENCE_UPDATE', payload: presence });

    return presence;
  }

  public getPresence(): UserPresence[] {
    return [...this.presence.values()];
  }

  ////////////////////
  // Event handling //
  ////////////////////

  /**
   * @description Emit a Server Sent Event.
   * @emits
   */
  private emitEvent(event: ServerSentEvent): void {
    this.eventEmitter.emit('sse', event);
  }

  /**
   * @description Subscribe to Server Sent Events.
   * @subscribes
   */
  public subscribeToEvents(callback: (event: ServerSentEvent) => void): () => void {
    const listener = (event: ServerSentEvent) => callback(event);

    this.eventEmitter.on('sse', listener);

    return () => this.eventEmitter.off('sse', listener);
  }
}
