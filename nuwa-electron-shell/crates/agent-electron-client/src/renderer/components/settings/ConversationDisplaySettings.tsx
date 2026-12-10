import React, { useEffect, useState } from "react";
import { Select, message } from "antd";
import { I18N_KEYS } from "@shared/constants";
import {
  CONVERSATION_DISPLAY_EVENT,
  CONVERSATION_DISPLAY_SETTING,
  isConversationDisplayLevel,
  type ConversationDisplayLevel,
} from "@shared/types/conversationDisplay";

type RowProps = {
  label: React.ReactNode;
  desc?: React.ReactNode;
  control?: React.ReactNode;
};

/**
 * 会话过程展示档位：三档即点即存，变更后广播事件让宿主 webview 重新注入。
 * 设置页不出现渲染器版本（V1/V2），只表达「看多少过程」。
 */
export function ConversationDisplaySettings({
  t,
  Row,
}: {
  t: (key: string) => string;
  Row: React.ComponentType<RowProps>;
}) {
  const [level, setLevel] = useState<ConversationDisplayLevel>("folded");
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        if (!window.electronAPI?.settings?.get)
          throw new Error("Settings unavailable");
        const value = await window.electronAPI.settings.get(
          CONVERSATION_DISPLAY_SETTING,
        );
        if (!current) return;
        setLevel(isConversationDisplayLevel(value) ? value : "folded");
        setReady(true);
      } catch {
        if (current) message.error(t(I18N_KEYS.Toast.ERROR.LOAD_FAILED));
      }
    })();
    return () => {
      current = false;
    };
  }, [t]);

  const change = async (next: ConversationDisplayLevel) => {
    if (!ready || saving || next === level) return;
    setSaving(true);
    try {
      const saved = await window.electronAPI?.settings?.set(
        CONVERSATION_DISPLAY_SETTING,
        next,
      );
      if (saved !== true) throw new Error("Setting not saved");
      setLevel(next);
      window.dispatchEvent(new Event(CONVERSATION_DISPLAY_EVENT));
    } catch {
      // 保存失败保留原档位，下一次渲染仍显示旧值
      message.error(t(I18N_KEYS.Toast.ERROR.CONFIG_SAVE_FAILED));
    } finally {
      setSaving(false);
    }
  };

  const label = t(I18N_KEYS.ConversationDisplay.TITLE);

  return (
    <Row
      label={label}
      desc={t(I18N_KEYS.ConversationDisplay.DESC)}
      control={
        <Select<ConversationDisplayLevel>
          aria-label={label}
          style={{ width: 140 }}
          value={level}
          disabled={!ready || saving}
          loading={saving}
          onChange={(value) => {
            void change(value);
          }}
          options={[
            {
              value: "folded",
              label: t(I18N_KEYS.ConversationDisplay.FOLDED),
            },
            {
              value: "standard",
              label: t(I18N_KEYS.ConversationDisplay.STANDARD),
            },
            {
              value: "detailed",
              label: t(I18N_KEYS.ConversationDisplay.DETAILED),
            },
          ]}
        />
      }
    />
  );
}