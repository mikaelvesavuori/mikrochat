/**
 * @description Direct Message related functionality.
 */
import { state } from './state.mjs';
import { messagesArea, messageInput } from './dom.mjs';
import { showToast, scrollToBottom } from './ui.mjs';
import { apiRequest, fetchImageWithAuth } from './api.mjs';
import { API_BASE_URL } from './config.mjs';
import {
  createMessageQuoteHtml,
  formatMessageContent,
  formatMessageTime,
  refreshQuotePreviewsForMessage,
  renderAttachmentsInMessage
} from './messages.mjs';
import { clearPendingUploads, createImageUploadPayload } from './images.mjs';
import { getInitials, escapeHtml } from './utils.mjs';
import { icon, reactionIcon } from './icons.mjs';

const DM_PAGE_LIMIT = 50;
let isLoadingMoreDMs = false;

/**
 * @description Load messages for a conversation with pagination.
 */
export async function loadDMMessagesForConversation(conversationId, before) {
  if (!messagesArea) return;

  try {
    let url = `/conversations/${conversationId}/messages?limit=${DM_PAGE_LIMIT}`;
    if (before) url += `&before=${encodeURIComponent(before)}`;

    const response = await apiRequest(url);
    const messages = response.messages || [];

    if (!before) {
      state.dmMessageCache.set(conversationId, messages);
      renderDMMessages(messages);
    } else {
      // Prepend older messages to cache
      const cached = state.dmMessageCache.get(conversationId) || [];
      state.dmMessageCache.set(conversationId, [...messages, ...cached]);
      prependDMMessages(messages);
    }

    // Show load more if full page
    if (messages.length >= DM_PAGE_LIMIT) {
      showDMLoadMoreButton(conversationId, messages[0].id);
    } else {
      removeDMLoadMoreButton();
    }
  } catch (error) {
    console.error('Failed to load DM messages:', error);
    if (!before) {
      messagesArea.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon('exclamation-circle', 'icon empty-state-svg')}</div>
          <h3>Failed to load messages</h3>
        </div>
      `;
    }
  }
}

function getGroupTimestamps(messagesByDate) {
  const timestamps = {};
  for (const [date, dayMessages] of Object.entries(messagesByDate)) {
    timestamps[date] = Math.min(
      ...dayMessages.map((message) => Number(new Date(message.createdAt)) || 0)
    );
  }
  return timestamps;
}

function prependDMMessages(messages) {
  if (!messagesArea || messages.length === 0) return;
  removeDMLoadMoreButton();
  const messagesByDate = groupMessagesByDate(messages);
  const dateTimestamps = getGroupTimestamps(messagesByDate);

  // Newest group first: content is appended to the end of the DOM,
  // which renders at the top with flex-direction: column-reverse.
  const sortedDates = Object.keys(messagesByDate).sort(
    (a, b) => dateTimestamps[b] - dateTimestamps[a]
  );

  for (const date of sortedDates) {
    const dayMessages = [...messagesByDate[date]].sort((a, b) => b.createdAt - a.createdAt);

    const existingDivider = Array.from(messagesArea.querySelectorAll('.message-date-divider')).find(
      (div) => div.textContent === date
    );

    if (existingDivider) {
      // Same day already exists in view — the divider marks the end of this
      // group's message run in the DOM, so older messages go BEFORE it.
      // dayMessages is sorted newest-first, which produces an ascending run.
      for (const message of dayMessages) {
        const el = createDMMessageElement(message);
        existingDivider.before(el);
        if (message.attachments) renderAttachmentsInMessage(message.id, message.attachments);
        if (message.images && message.images.length > 0)
          renderDMImagesInMessage(message.id, message.images);
      }
      continue;
    }

    for (const message of dayMessages) {
      const el = createDMMessageElement(message);
      messagesArea.appendChild(el);
      if (message.attachments) renderAttachmentsInMessage(message.id, message.attachments);
      if (message.images && message.images.length > 0) renderDMImagesInMessage(message.id, message.images);
    }

    const dateDivider = document.createElement('div');
    dateDivider.className = 'message-date-divider';
    dateDivider.textContent = date;
    messagesArea.appendChild(dateDivider);
  }
}

function showDMLoadMoreButton(conversationId, oldestId) {
  removeDMLoadMoreButton();
  const btn = document.createElement('button');
  btn.className = 'load-more-btn';
  btn.id = 'load-more-dm-messages';
  btn.textContent = 'Load older messages';
  btn.addEventListener('click', async () => {
    if (isLoadingMoreDMs) return;
    isLoadingMoreDMs = true;
    btn.textContent = 'Loading...';
    await loadDMMessagesForConversation(conversationId, oldestId);
    isLoadingMoreDMs = false;
  });
  messagesArea.appendChild(btn);
}

function removeDMLoadMoreButton() {
  const existing = document.getElementById('load-more-dm-messages');
  if (existing) existing.remove();
}

/**
 * @description Create a DOM element from a DM message.
 */
function createDMMessageElement(message) {
  const temp = document.createElement('div');
  temp.innerHTML = renderDMMessage(message);
  return temp.firstElementChild;
}

/**
 * @description Render DM messages in the messages area.
 * Uses the same prepend pattern as channel messages for correct
 * ordering with flex-direction: column-reverse.
 */
export function renderDMMessages(messages) {
  if (!messagesArea) return;

  if (messages.length === 0) {
    messagesArea.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icon('at-symbol', 'icon empty-state-svg')}</div>
        <h3>Start the conversation</h3>
        <p>Send a message to start chatting</p>
      </div>
    `;
    return;
  }

  messagesArea.innerHTML = '';
  for (const message of messages) state.messageCache.set(message.id, message);

  const messagesByDate = groupMessagesByDate(messages);
  const dateTimestamps = getGroupTimestamps(messagesByDate);

  const sortedDates = Object.keys(messagesByDate).sort(
    (a, b) => dateTimestamps[a] - dateTimestamps[b]
  );

  for (const date of sortedDates) {
    const dateDivider = document.createElement('div');
    dateDivider.className = 'message-date-divider';
    dateDivider.textContent = date;
    messagesArea.prepend(dateDivider);

    const dayMessages = messagesByDate[date];
    for (const message of dayMessages) {
      const el = createDMMessageElement(message);
      messagesArea.prepend(el);
      if (message.attachments) renderAttachmentsInMessage(message.id, message.attachments);
      if (message.images && message.images.length > 0) renderDMImagesInMessage(message.id, message.images);
    }
  }

  scrollToBottom();
}

/**
 * @description Group messages by date.
 */
function groupMessagesByDate(messages) {
  const groups = {};

  for (const message of messages) {
    const date = new Date(message.createdAt);
    const dateKey = formatDateKey(date);

    if (!groups[dateKey]) {
      groups[dateKey] = [];
    }
    groups[dateKey].push(message);
  }

  return groups;
}

/**
 * @description Format date for grouping.
 */
function formatDateKey(date) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);

  if (date.toDateString() === today.toDateString()) {
    return 'Today';
  } else if (date.toDateString() === yesterday.toDateString()) {
    return 'Yesterday';
  } else {
    return date.toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric'
    });
  }
}

/**
 * @description Render a single DM message.
 */
export function renderDMMessage(message) {
  const isOwnMessage = message.author.id === state.currentUser?.id;
  const initials = getInitials(message.author.userName);
  const time = formatMessageTime(message.createdAt);
  const content = formatMessageContent(message.content);
  state.messageCache.set(message.id, message);
  refreshQuotePreviewsForMessage(message.id);
  const quoteHtml = createMessageQuoteHtml(message);

  // Render images if present - use placeholder containers, actual images loaded via fetchImageWithAuth
  let imagesHtml = '';
  if (message.images && message.images.length > 0) {
    imagesHtml = '<div class="message-images-container">';
    for (const img of message.images) {
      const containerId = `img-container-${message.id}-${img}`;
      imagesHtml += `
        <div class="message-image-container" id="${containerId}"></div>
      `;
    }
    imagesHtml += '</div>';
  }

  const filesHtml =
    message.attachments && message.attachments.length > 0
      ? '<div class="message-files-container"></div>'
      : '';

  // Render reactions
  const reactionsHtml = renderDMReactions(message);

  // Actions (edit/delete for own messages)
  let actionsHtml = '';
  if (isOwnMessage) {
    actionsHtml = `
      <div class="message-actions">
        <button class="message-edit" data-message-id="${message.id}" data-is-dm="true">Edit</button>
        <button class="message-delete" data-message-id="${message.id}" data-is-dm="true">Delete</button>
        <button class="quote-dm-message" data-message-id="${message.id}">Quote</button>
        <button class="copy-dm-message-link" data-message-id="${message.id}">Copy Link</button>
      </div>
    `;
  } else {
    actionsHtml = `
      <div class="message-actions">
        <button class="quote-dm-message" data-message-id="${message.id}">Quote</button>
        <button class="copy-dm-message-link" data-message-id="${message.id}">Copy Link</button>
      </div>
    `;
  }

  return `
    <div class="message" id="message-${message.id}" data-id="${message.id}" data-is-dm="true">
      <div class="message-avatar">${escapeHtml(initials)}</div>
      <div class="message-content">
        <div class="message-header">
          <span class="message-author">${escapeHtml(message.author.userName)}</span>
          <span class="message-time">${time}</span>
        </div>
        ${quoteHtml}
        <div class="message-text">${content}</div>
        ${imagesHtml}
        ${filesHtml}
        ${reactionsHtml}
        ${actionsHtml}
      </div>
    </div>
  `;
}

/**
 * @description Render images for a DM message using authenticated fetch.
 */
export async function renderDMImagesInMessage(messageId, images) {
  const messageElement = document.querySelector(`.message[data-id="${messageId}"]`);

  if (messageElement) {
    let imagesContainer = messageElement.querySelector('.message-images-container');

    if (!imagesContainer) {
      const messageContent = messageElement.querySelector('.message-content');
      imagesContainer = document.createElement('div');
      imagesContainer.className = 'message-images-container';

      const reactionsContainer = messageElement.querySelector('.message-reactions');
      messageContent.insertBefore(imagesContainer, reactionsContainer);
    }

    for (const image of images) {
      const imageUrl = `${API_BASE_URL}/conversations/${state.currentConversationId}/messages/image/${image}`;
      const containerId = `img-container-${messageId}-${image}`;

      let imageContainer = document.getElementById(containerId);
      if (!imageContainer) {
        imageContainer = document.createElement('div');
        imageContainer.id = containerId;
        imageContainer.className = 'message-image-container';
        imagesContainer.appendChild(imageContainer);
      }
      await fetchImageWithAuth(imageUrl, containerId, messageId, image);
    }
  }
}

/**
 * @description Render reactions for a DM message.
 */
function renderDMReactions(message) {
  if (!message.reactions || Object.keys(message.reactions).length === 0) {
    return `
      <div class="message-reactions">
        <div class="add-reaction" data-message-id="${message.id}">${icon('plus', 'icon add-reaction-icon')}</div>
      </div>
    `;
  }

  // Group reactions by emoji
  const reactionCounts = {};
  const userReactionMap = {};

  for (const [userId, emojis] of Object.entries(message.reactions)) {
    for (const emoji of emojis) {
      if (!reactionCounts[emoji]) {
        reactionCounts[emoji] = 0;
        userReactionMap[emoji] = [];
      }
      reactionCounts[emoji]++;
      userReactionMap[emoji].push(userId);
    }
  }

  let html = '<div class="message-reactions">';

  for (const [emoji, count] of Object.entries(reactionCounts)) {
    const hasUserReacted = userReactionMap[emoji].includes(state.currentUser?.id);
    html += `
      <div class="reaction ${hasUserReacted ? 'user-reacted' : ''}"
           data-message-id="${escapeHtml(message.id)}"
           data-reaction="${escapeHtml(emoji)}">
        <span class="reaction-symbol">${reactionIcon(emoji)}</span>
        <span class="reaction-count">${count}</span>
      </div>
    `;
  }

  html += `<div class="add-reaction" data-message-id="${message.id}">${icon('plus', 'icon add-reaction-icon')}</div>`;
  html += '</div>';

  return html;
}

/**
 * @description Send a DM message.
 */
export async function sendDMMessage(content, images = [], attachments = []) {
  if (!state.currentConversationId) return;

  try {
    const response = await apiRequest(
      `/conversations/${state.currentConversationId}/messages`,
      'POST',
      {
        content,
        images,
        attachments,
        quotedMessageId: state.quotedMessage?.id
      }
    );

    // Clear input
    if (messageInput) {
      messageInput.value = '';
      messageInput.style.height = 'auto';
    }

    clearPendingUploads();
    state.quotedMessage = null;
    const { updateQuotedMessageUI } = await import('./ui.mjs');
    updateQuotedMessageUI();

    return response.message;
  } catch (error) {
    console.error('Failed to send DM:', error);
    showToast(error.message || 'Failed to send message', 'error');
    throw error;
  }
}

/**
 * @description Upload an image for a DM.
 * @param {Object} fileData - Object with name and blob properties
 */
export async function uploadDMImage(fileData) {
  if (!state.currentConversationId) return null;

  try {
    const payload = await createImageUploadPayload(fileData);

    const response = await apiRequest(
      `/conversations/${state.currentConversationId}/messages/image`,
      'POST',
      payload
    );

    return response.filename;
  } catch (error) {
    console.error('Failed to upload DM image:', error);
    showToast('Failed to upload image', 'error');
    return null;
  }
}

/**
 * @description Delete a DM message.
 */
export async function deleteDMMessage(messageId) {
  if (!state.currentConversationId) return;

  try {
    await apiRequest(
      `/conversations/${state.currentConversationId}/messages/${messageId}`,
      'DELETE'
    );
    showToast('Message deleted', 'success');
  } catch (error) {
    console.error('Failed to delete DM:', error);
    showToast(error.message || 'Failed to delete message', 'error');
  }
}

/**
 * @description Update a DM message.
 */
export async function updateDMMessage(messageId, content, images) {
  if (!state.currentConversationId) return;

  try {
    const response = await apiRequest(
      `/conversations/${state.currentConversationId}/messages/${messageId}`,
      'PUT',
      { content, images }
    );
    showToast('Message updated', 'success');
    return response.message;
  } catch (error) {
    console.error('Failed to update DM:', error);
    showToast(error.message || 'Failed to update message', 'error');
    throw error;
  }
}

/**
 * @description Append a new DM message to the view (from SSE).
 */
export function appendDMMessage(message) {
  if (
    !messagesArea ||
    state.viewMode !== 'dm' ||
    state.currentConversationId !== message.channelId
  ) {
    return;
  }

  // Check if this message already exists
  const existingEl = messagesArea.querySelector(`.message[data-id="${message.id}"]`);
  if (existingEl) return;

  // Add to cache
  const cachedMessages = state.dmMessageCache.get(message.channelId) || [];
  cachedMessages.push(message);
  state.dmMessageCache.set(message.channelId, cachedMessages);

  // Check for empty state and replace it
  const emptyState = messagesArea.querySelector('.empty-state');
  if (emptyState) {
    messagesArea.innerHTML = '';
  }

  // Check if we need to add a date divider (first in DOM = newest with column-reverse)
  const messageDate = formatDateKey(new Date(message.createdAt));
  const newestDivider = messagesArea.querySelector('.message-date-divider');
  if (!newestDivider || newestDivider.textContent !== messageDate) {
    const divider = document.createElement('div');
    divider.className = 'message-date-divider';
    divider.textContent = messageDate;
    messagesArea.insertBefore(divider, messagesArea.firstChild);
  }

  // Insert message at the visual bottom (first child due to column-reverse)
  const messageEl = createDMMessageElement(message);
  messagesArea.insertBefore(messageEl, messagesArea.firstChild);
  if (message.attachments) renderAttachmentsInMessage(message.id, message.attachments);
  if (message.images && message.images.length > 0) renderDMImagesInMessage(message.id, message.images);

  scrollToBottom();
}

/**
 * @description Update a DM message in the view (from SSE).
 */
export function updateDMMessageInView(message) {
  if (
    !messagesArea ||
    state.viewMode !== 'dm' ||
    state.currentConversationId !== message.channelId
  ) {
    return;
  }

  const existingEl = messagesArea.querySelector(`.message[data-id="${message.id}"]`);
  if (!existingEl) return;

  // Update cache
  const cachedMessages = state.dmMessageCache.get(message.channelId) || [];
  const index = cachedMessages.findIndex((m) => m.id === message.id);
  if (index !== -1) {
    cachedMessages[index] = message;
    state.dmMessageCache.set(message.channelId, cachedMessages);
  }

  // Replace message element
  existingEl.replaceWith(createDMMessageElement(message));
  if (message.attachments) renderAttachmentsInMessage(message.id, message.attachments);
  if (message.images && message.images.length > 0) renderDMImagesInMessage(message.id, message.images);
}

/**
 * @description Remove a DM message from the view (from SSE).
 */
export function removeDMMessageFromView(messageId, conversationId) {
  if (!messagesArea || state.viewMode !== 'dm' || state.currentConversationId !== conversationId) {
    return;
  }

  const existingEl = messagesArea.querySelector(`.message[data-id="${messageId}"]`);
  if (existingEl) {
    existingEl.remove();
  }

  // Update cache
  const cachedMessages = state.dmMessageCache.get(conversationId) || [];
  const filtered = cachedMessages.filter((m) => m.id !== messageId);
  state.dmMessageCache.set(conversationId, filtered);

  // Show empty state if no messages left
  if (filtered.length === 0) {
    messagesArea.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icon('at-symbol', 'icon empty-state-svg')}</div>
        <h3>Start the conversation</h3>
        <p>Send a message to start chatting</p>
      </div>
    `;
  }
}
