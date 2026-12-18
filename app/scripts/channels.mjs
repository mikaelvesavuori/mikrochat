import { state } from './state.mjs';
import { channelsList, currentChannelName, messagesArea } from './dom.mjs';
import { apiRequest } from './api.mjs';
import { showToast, renderChannelItem, updateDocumentTitle } from './ui.mjs';
import { loadMessagesForChannel } from './messages.mjs';
import { setupMessageEvents } from './events.mjs';
import { storage } from './storage.mjs';

/**
 * @description Load data for all channels on the server.
 */
export async function loadChannels() {
  try {
    const { channels } = await apiRequest('/channels');

    channelsList.innerHTML = '';
    state.channelCache.clear();

    for (const channel of channels) {
      state.channelCache.set(channel.id, channel);
      await renderChannelItem(channel);
    }

    if (channels.length > 0 && !state.currentChannelId) {
      let savedChannelId = null;
      try {
        savedChannelId = await storage.getItem('currentChannelId');
      } catch (_e) {
        // Fall through
      }
      // Keep a legacy fallback for older local-only selections.
      if (!savedChannelId) {
        savedChannelId = localStorage.getItem('lastChannelId');
      }
      const channelToSelect = channels.find((c) => c.id === savedChannelId) || channels[0];
      await selectChannel(channelToSelect.id, channelToSelect.name);
    }

    return channels;
  } catch (_error) {
    showToast('Failed to load channels', 'error');
    return [];
  }
}

/**
 * @description Navigate to a given channel.
 */
export async function selectChannel(channelId, channelName) {
  if (channelId === state.currentChannelId && state.viewMode === 'channel') return;

  // Clear DM selection
  state.currentConversationId = null;
  state.viewMode = 'channel';
  document.querySelectorAll('.dm-item').forEach((el) => {
    el.classList.remove('active');
  });

  // Restore # prefix for channels
  currentChannelName.style.removeProperty('--channel-prefix');

  state.currentChannelId = channelId;
  const cachedChannel = state.channelCache.get(channelId);
  currentChannelName.textContent = channelName;
  if (cachedChannel?.topic) currentChannelName.title = cachedChannel.topic;
  else currentChannelName.removeAttribute('title');
  await storage.setItem('currentChannelId', channelId);
  localStorage.setItem('lastChannelId', channelId);

  // Reset unread count for this channel
  state.unreadCounts.set(channelId, 0);
  updateDocumentTitle();

  const channels = channelsList.querySelectorAll('.channel-item');
  for (const channel of channels) {
    if (channel.dataset.id === channelId) {
      channel.classList.add('active');

      // Update the channel item to remove notification badge
      const channelObj = state.channelCache.get(channelId) || {
        id: channelId,
        name: channelName
      };
      if (channel.querySelector('.channel-settings')) channelObj.createdBy = state.currentUser.id;

      await renderChannelItem(channelObj);
    } else {
      channel.classList.remove('active');
    }
  }

  await loadMessagesForChannel(channelId);

  await setupMessageEvents(channelId);
}

/**
 * @description Create a channel and then directly navigate to it.
 */
export async function createChannel(name, options = {}) {
  try {
    const { channel } = await apiRequest('/channels', 'POST', {
      name,
      ...options
    });
    showToast(`Channel #${name} created successfully!`);
    await loadChannels();
    await selectChannel(channel.id, channel.name);
  } catch (error) {
    showToast(error.message || 'Failed to create channel', 'error');
    throw error;
  }
}

/**
 * @description Delete a channel and then navigate directly to the first ("General") channel.
 */
export async function deleteChannel(channelId) {
  const deletedActiveChannel = state.currentChannelId === channelId;

  try {
    await apiRequest(`/channels/${channelId}`, 'DELETE');
    showToast('Channel deleted successfully');
    const channels = await loadChannels();

    if (!deletedActiveChannel) return;

    const next = channels[0];
    if (next) {
      await selectChannel(next.id, next.name);
      return;
    }

    // No channels left (cannot normally happen — the General channel is protected)
    state.currentChannelId = null;
    messagesArea.innerHTML = '';
    currentChannelName.textContent = 'No channels';
  } catch (error) {
    showToast(error.message || 'Failed to delete channel', 'error');
    throw error;
  }
}

/**
 * @description Update the name of a channel.
 */
export async function updateChannelName(channelId, name, options = {}) {
  try {
    const { channel } = await apiRequest(`/channels/${channelId}`, 'PUT', {
      name,
      ...options
    });
    showToast(`Channel renamed to #${name} successfully`);

    // Update current channel name if we're viewing the updated channel
    if (state.currentChannelId === channelId) currentChannelName.textContent = name;

    await loadChannels();

    return channel;
  } catch (error) {
    showToast(error.message || 'Failed to update channel name', 'error');
    throw error;
  }
}

/**
 * @description Navigate to the last used channel.
 */
export async function restoreLastChannel() {
  let savedChannelId = null;
  try {
    savedChannelId = await storage.getItem('currentChannelId');
  } catch (_e) {
    // Fall through
  }
  if (!savedChannelId) {
    savedChannelId = localStorage.getItem('lastChannelId');
  }
  if (!savedChannelId) return;

  const channelEl = document.querySelector(`.channel-item[data-id="${savedChannelId}"]`);
  if (channelEl) channelEl.click();
}
