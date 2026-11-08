function createBrowserWorkspaceActions({ data, host, previews, dialog }) {
  const restoring = new Set();
  return async function manage(taskId, workspaceCapabilityId, action, origin) {
    if (action === 'retention') data.setRetention(taskId, !data.task(taskId).retain);
    else if (action === 'clear-site' || action === 'clear-task') {
      if (action === 'clear-site' && !origin) throw new Error('Open a site before clearing its login data.');
      const target = action === 'clear-site' ? new URL(origin).origin : null;
      const answer = await dialog.showMessageBox({ type: 'warning', title: 'Clear browser data', message: target ? `Clear login and site data for ${target}?` : 'Clear all browser login and site data for this task?', detail: 'Browsers for this task will close. Other tasks and your normal Chrome profile are separate.', buttons: ['Cancel', 'Clear data'], defaultId: 0, cancelId: 0 });
      if (answer.response === 1) {
        await data.beginCleanup(taskId);
        try {
          for (const browser of [...host.sessions.values()].filter(browser => browser.ownerSessionId === taskId)) {
            await host.pauseSession(taskId, browser.id);
            await host.closeSession(taskId, browser.id);
          }
          if (target) for (const mode of data.externalModes(taskId)) await host.clearExternalSiteData(taskId, mode, target);
          await data.clear(taskId, target);
        } finally { data.cleaning.delete(taskId); }
      }
    } else if (action === 'restore') {
      data.assertReady(taskId);
      if (restoring.has(taskId)) throw new Error('This task is already restoring its browser tabs.');
      restoring.add(taskId);
      const snapshots = data.recovery(taskId);
      try {
        await data.createGuarded(taskId, async () => {
          const restoredIds = [];
          for (const saved of snapshots) {
            if ([...host.sessions.values()].some(browser => browser.recoveryId === saved.id || browser.id === saved.id)) continue;
            let restoredId;
            try {
              if (saved.kind === 'preview') {
                const state = await previews.create({ taskId, workspaceCapabilityId, previewSessionId: saved.id, userTakeover: true, url: saved.tabs[0].url, allowedOrigin: saved.allowed_origin, allowedOrigins: saved.allowed_origins });
                restoredId = state.preview_session_id;
                restoredIds.push(restoredId);
                data.assertReady(taskId);
                const request = { taskId, workspaceCapabilityId, previewSessionId: state.preview_session_id };
                const root = previews.requireOwned(request);
                for (const tab of saved.tabs.slice(1)) {
                  await previews.newTab({ ...request, url: tab.url });
                  data.assertReady(taskId);
                }
                previews.switchTab({ ...request, tabId: root.tabs[saved.active_index]?.id || root.tabs[0].id });
                previews.setZoom({ ...request, zoomFactor: saved.zoom || 1 });
                const browser = host.sessions.get(state.preview_session_id);
                if (browser) { browser.recoveryId = saved.id; await host.pauseSession(taskId, browser.id); }
              } else {
                const browser = ["chrome", "edge"].includes(saved.mode) ? await host.createUserBrowser(taskId, saved.mode, 'about:blank') : await host.createIsolated(taskId);
                try { data.assertReady(taskId); }
                catch (failure) { await host.close(browser); throw failure; }
                browser.paused = true;
                browser.userTakeover = true;
                restoredId = browser.id;
                restoredIds.push(restoredId);
                host.sessions.set(browser.id, browser);
                browser.recoveryId = saved.id;
                await host.navigateSession(browser, saved.tabs[0].url);
                data.assertReady(taskId);
                for (const tab of saved.tabs.slice(1)) {
                  await host.newTab(browser, tab.url);
                  data.assertReady(taskId);
                }
                await host.switchTab(browser, browser.tabs[saved.active_index]?.id || browser.tabs[0].id);
                browser.tabs.find(tab => tab.id === browser.activeTabId)?.webContents?.setZoomFactor(saved.zoom || 1);
                await host.pauseSession(taskId, browser.id);
                data.forget(taskId, saved.id);
              }
            } catch (failure) {
              if (restoredId && host.sessions.has(restoredId)) await host.closeSession(taskId, restoredId).catch(() => {});
              data.remember(taskId, saved.id, saved);
              throw failure;
            }
          }
          return restoredIds;
        }, async ids => {
          for (const id of ids) if (host.sessions.has(id)) await host.closeSession(taskId, id);
        });
      } finally { restoring.delete(taskId); }
    } else if (!['status', 'downloads'].includes(action)) throw new Error('Unknown browser workspace action.');
    return { task_id: taskId, ...(await data.profile(taskId)), sessions: host.listSessions(taskId) };
  };
}

module.exports = { createBrowserWorkspaceActions };
