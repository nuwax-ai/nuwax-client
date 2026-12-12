import { ipcMain } from 'electron';
import { getDb, readSetting, writeSetting } from '../db';
import log from 'electron-log';
import { readQuickInitConfig } from '../bootstrap/quickInit';
import { DORMANCY_SETTING_KEY, refreshHostActivity } from '../services/hostActivity';
import { APP_NAME_IDENTIFIER, IS_DEV_PROFILE } from '@shared/constants';
import { CAPTURE_HIDE_WINDOW_SETTING, CAPTURE_SHORTCUT_SETTING, CAPTURE_RECORD_SHORTCUT_SETTING, CAPTURE_SHORTCUT_UNAVAILABLE_ERROR, captureShortcut, recordShortcut, parseCaptureShortcut } from '@shared/features/capture/contract';
import { notifyCapturePreferencesChanged, saveCaptureShortcutPreference, refreshDesktopBrowserAgentPreference, refreshDesktopBrowserWindows } from '../features';
import { LOCAL_FILES_ENABLED_SETTING } from '@shared/features/local-files/contract';
import { IM_MESSAGE_SOUND_SETTING } from '@shared/types/imReceiver';
import { UPDATE_CHANNEL_SETTING_KEY, UPDATE_CHANNEL_SWITCH_SETTING_KEY, isUpdateChannel } from '@shared/types/updateChannel';
import { UPDATE_AUTO_DOWNLOAD_SETTING_KEY } from '@shared/types/updateTypes';
import { BROWSER_AGENT_ENABLED_SETTING, BROWSER_SETTING, BROWSER_FEATURE_SETTING } from '@shared/features/browser/contract';
import { sanitizeCommercialPortSetting, projectCommercialPortSetting, AUTOMATIC_PORTS_KEY, AUTOMATIC_PORTS_MIGRATED_KEY } from '../services/commercialLocalPorts';

export function registerSettingsHandlers(): void {
  // Settings
  ipcMain.handle('settings:get', (_, key: string) => {
    const db = getDb();
    if (!db) return null;
    const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    const row = stmt.get(key) as { value: string } | undefined;
    return projectCommercialPortSetting(key, row ? JSON.parse(row.value) : null);
  });

  ipcMain.handle('settings:set', (_, key: string, value: unknown) => {
    const db = getDb();
    if (!db) return false;
    if (key === UPDATE_CHANNEL_SWITCH_SETTING_KEY) return false;
    const persist = (next: unknown) => {
      if (next === null || next === undefined) {
        db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      } else {
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(next));
      }
    };
    if (key === UPDATE_CHANNEL_SETTING_KEY) {
      if (!isUpdateChannel(value)) return false;
      const next = value;
      return import('../services/autoUpdater').then(({ changeUpdateChannel }) =>
        changeUpdateChannel(next, () => persist(next)));
    }
    if (key === UPDATE_AUTO_DOWNLOAD_SETTING_KEY) {
      if (value != null && typeof value !== 'boolean') return false;
      return import('../services/autoUpdater').then(({ refreshAutoDownloadPreference }) => {
        persist(value);
        refreshAutoDownloadPreference();
        return true;
      });
    }
    if (key === LOCAL_FILES_ENABLED_SETTING && value != null && typeof value !== 'boolean') return false;
    if (key === IM_MESSAGE_SOUND_SETTING && value != null && typeof value !== 'boolean') return false;
    if (key === BROWSER_SETTING && value != null && value !== 'in-app' && value !== 'system') return false;
    const changesBrowserAgent = key === BROWSER_AGENT_ENABLED_SETTING || key === BROWSER_FEATURE_SETTING;
    if (changesBrowserAgent && value != null && typeof value !== 'boolean') return false;
    if ([CAPTURE_SHORTCUT_SETTING, CAPTURE_RECORD_SHORTCUT_SETTING].includes(key)) {
      const shortcut = value == null ? (key === CAPTURE_SHORTCUT_SETTING ? captureShortcut(null) : recordShortcut(null)) : parseCaptureShortcut(value);
      if (!shortcut) return false;
      const other = key === CAPTURE_SHORTCUT_SETTING ? recordShortcut(readSetting(CAPTURE_RECORD_SHORTCUT_SETTING)) : captureShortcut(readSetting(CAPTURE_SHORTCUT_SETTING));
      if (shortcut === other) return false;
      const action = key === CAPTURE_SHORTCUT_SETTING ? 'screenshot' : 'mp4';
      if (IS_DEV_PROFILE) persist(shortcut);
      else if (!saveCaptureShortcutPreference(shortcut, action, () => persist(shortcut))) throw new Error(CAPTURE_SHORTCUT_UNAVAILABLE_ERROR);
      notifyCapturePreferencesChanged();
      return true;
    }
    if (key === CAPTURE_HIDE_WINDOW_SETTING && value != null && typeof value !== 'boolean') return false;
    if (APP_NAME_IDENTIFIER === 'nuwax' && [AUTOMATIC_PORTS_KEY, AUTOMATIC_PORTS_MIGRATED_KEY].includes(key)) return false;
    value = sanitizeCommercialPortSetting(key, value);
    persist(value);
    if (changesBrowserAgent) {
      const refreshed = refreshDesktopBrowserAgentPreference();
      return refreshed ? refreshed.then(() => true) : true;
    }
    if (key === 'theme_mode') refreshDesktopBrowserWindows();
    if (key === DORMANCY_SETTING_KEY) {
      try {
        refreshHostActivity();
      } catch (error) {
        log.warn('[Settings] Host activity refresh failed after saving dormancy setting', error);
      }
    }
    return true;
  });

  // Mirror / Registry — 只读摘要、诊断检测与本机覆盖（写最低优先级的 SQLite 层）
  ipcMain.handle('mirror:get', async () => {
    const { getResolvedMirrorConfig, summarizeMirror } = await import('../services/system/mirrorConfig');
    const { getLastMirrorProbe } = await import('../services/system/mirrorProbe');
    const { MIRROR_PRESETS } = await import('../services/system/dependencies');
    // summarizeMirror 的 probe 恒为 null，这里用最近一次检测的结果覆盖
    return { ...summarizeMirror(getResolvedMirrorConfig()), presets: MIRROR_PRESETS, probe: getLastMirrorProbe() };
  });

  ipcMain.handle('mirror:check', async () => {
    const { runMirrorProbe } = await import('../services/system/mirrorProbe');
    try {
      const results = await runMirrorProbe();
      return { success: true, results };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('mirror:set', async (_, config: Record<string, unknown>) => {
    const { validateMirrorSettings, readMirrorFile, resolveMirrorConfig, applyMirrorConfig } =
      await import('../services/system/mirrorConfig');
    // 只存合法值；合法值为空（入参 {} 或全不合法）不写库、不重新生效
    const { values, problems } = validateMirrorSettings(config);
    if (Object.keys(values).length > 0) {
      // 校验不会抛；写库或重新生效抛错按本文件约定返回，不让 invoke 拒绝
      try {
        // writeSetting 在数据库未打开时返回 false 而不抛：按失败处理，不重新生效
        if (writeSetting('mirror_config', values) !== true) {
          return { success: false, error: 'mirror_config was not persisted (settings database unavailable)' };
        }
        // 与启动时同一写法重新读各层并生效；不在这里触发后台检测
        applyMirrorConfig(
          resolveMirrorConfig({
            ...readMirrorFile(),
            env: process.env,
            sqlite: readSetting('mirror_config'),
          }),
        );
      } catch (error) {
        return { success: false, error: String(error) };
      }
    }
    return {
      success: problems.length === 0,
      ...(problems.length > 0 ? { error: problems.join('; ') } : {}),
    };
  });

  // Quick Init — 读取 ~/.nuwaclaw/nuwaclaw.json 快捷配置
  ipcMain.handle('quickInit:getConfig', () => {
    const config = readQuickInitConfig();
    return sanitizeCommercialPortSetting('step1_config', config);
  });
}
