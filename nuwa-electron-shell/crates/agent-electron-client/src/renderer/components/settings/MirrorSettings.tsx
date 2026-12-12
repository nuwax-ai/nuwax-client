/**
 * 设置页「镜像源」只读分组。
 *
 * - 分组（外框、标题、卡片）由本组件自渲染，样式复用 SettingsPage.module.css：
 *   没有任何自定义项时（sources 为空）整块不出现，公网用户不感知。
 * - 配置由管理员经文件 / 环境变量 / 服务端下发，界面只读；本机覆盖（SQLite 层）
 *   只对镜像检测写回的合法值生效，不在界面提供编辑。
 * - MirrorSettingsView 是纯展示；MirrorSettings 是容器（get / check 两个 IPC）。
 *   摘要与检测数据里的地址已脱敏；probe 数组是主进程 getLastMirrorProbe()
 *   返回的副本。旧回包形状（没有 sources）按没有自定义项处理，整组不渲染；
 *   宿主不带 mirror.check（旧版本 preload）时不渲染「重新检测」按钮，
 *   检测过的结果照常显示。
 */

import React, { useEffect, useState } from "react";
import { Button, message } from "antd";
import { I18N_KEYS } from "@shared/constants";
import type {
  MirrorProbeResult,
  MirrorSource,
  MirrorSummary,
} from "@shared/types/electron";
import styles from "../../styles/components/SettingsPage.module.css";

type MirrorRow = React.ComponentType<{
  label: React.ReactNode;
  desc?: React.ReactNode;
  descMono?: boolean;
  control?: React.ReactNode;
}>;

/** 来源标签：MirrorSource 的值 → 文案键。没有来源（内置预设）不显示标签。 */
const SOURCE_LABEL_KEYS: Record<MirrorSource, string> = {
  file: I18N_KEYS.Mirrors.SOURCE_FILE,
  env: I18N_KEYS.Mirrors.SOURCE_ENV,
  sqlite: I18N_KEYS.Mirrors.SOURCE_SQLITE,
  server: I18N_KEYS.Mirrors.SOURCE_SERVER,
};

/** 检测结论 → 文案键。 */
const PROBE_STATUS_KEYS: Record<MirrorProbeResult["status"], string> = {
  ok: I18N_KEYS.Mirrors.RESULT_OK,
  auth_required: I18N_KEYS.Mirrors.RESULT_AUTH,
  tls_error: I18N_KEYS.Mirrors.RESULT_TLS,
  unreachable: I18N_KEYS.Mirrors.RESULT_UNREACHABLE,
  http_error: I18N_KEYS.Mirrors.RESULT_HTTP,
};

/** 检测行的「名称」→ 文案键（与字段行共用同一组词）。 */
const PROBE_FIELD_KEYS: Record<MirrorProbeResult["field"], string> = {
  npmRegistry: I18N_KEYS.Mirrors.NPM_REGISTRY,
  pypiIndexUrl: I18N_KEYS.Mirrors.PYPI_INDEX_URL,
  pythonInstallMirror: I18N_KEYS.Mirrors.PYTHON_INSTALL_MIRROR,
};

/** nativeTls 的开 / 关用 About 页已有的通用词（四语言齐全），不为此新增键。 */
const SWITCH_ON_KEY = "Claw.About.switchOn";
const SWITCH_OFF_KEY = "Claw.About.switchOff";

export function MirrorSettingsView({
  t,
  Row,
  styles,
  data,
  checking,
  onCheck,
}: {
  t: (key: string) => string;
  Row: MirrorRow;
  styles: { group: string; groupTitle: string; groupCard: string };
  data: MirrorSummary | null;
  checking: boolean;
  /** 宿主不带 mirror.check（旧版本 preload）时传 undefined：不渲染「重新检测」按钮。 */
  onCheck?: () => void;
}): JSX.Element | null {
  // sources 缺失（旧回包形状）按空对象处理：没有自定义项，整组不渲染
  if (data == null || Object.keys(data.sources ?? {}).length === 0) return null;

  // 地址行：地址（等宽字体）加来源标签；内置预设的地址没有标签
  const addressDesc = (value: string, source: MirrorSource | undefined) =>
    source === undefined ? value : `${value} · ${t(SOURCE_LABEL_KEYS[source])}`;

  // 证书行：三项任何一项配了才显示；描述逐行列出路径、开关与主机列表
  const certLines: React.ReactNode[] = [];
  if (data.caCertFile !== undefined) {
    certLines.push(
      <div key="caCertFile">
        {t(I18N_KEYS.Mirrors.CA_CERT_FILE)}: {data.caCertFile}
      </div>,
    );
  }
  if (data.nativeTls !== undefined) {
    certLines.push(
      <div key="nativeTls">
        {t(I18N_KEYS.Mirrors.NATIVE_TLS)}:{" "}
        {data.nativeTls ? t(SWITCH_ON_KEY) : t(SWITCH_OFF_KEY)}
      </div>,
    );
  }
  if ((data.insecureHosts?.length ?? 0) > 0) {
    certLines.push(
      <div key="insecureHosts">
        {t(I18N_KEYS.Mirrors.INSECURE_HOSTS)}: {data.insecureHosts?.join(", ")}
      </div>,
    );
  }

  // 检测行：每个检测过的地址一行「名称：结果（错误码）」
  const probeLines = (data.probe ?? []).map((result) => (
    <div key={result.field}>
      {t(PROBE_FIELD_KEYS[result.field])}: {t(PROBE_STATUS_KEYS[result.status])}
      {result.detail ? ` (${result.detail})` : ""}
    </div>
  ));

  return (
    <div className={styles.group}>
      <div className={styles.groupTitle}>{t(I18N_KEYS.Mirrors.TITLE)}</div>
      <div className={styles.groupCard}>
        {/* 描述行只有 label（分组标题已是「镜像源」，不再重复一遍标题） */}
        <Row label={t(I18N_KEYS.Mirrors.DESC)} />
        <Row
          label={t(I18N_KEYS.Mirrors.NPM_REGISTRY)}
          desc={addressDesc(data.npmRegistry, data.sources.npmRegistry)}
          descMono
        />
        <Row
          label={t(I18N_KEYS.Mirrors.PYPI_INDEX_URL)}
          desc={addressDesc(data.pypiIndexUrl, data.sources.pypiIndexUrl)}
          descMono
        />
        {data.pythonInstallMirror !== undefined && (
          <Row
            label={t(I18N_KEYS.Mirrors.PYTHON_INSTALL_MIRROR)}
            desc={addressDesc(
              data.pythonInstallMirror,
              data.sources.pythonInstallMirror,
            )}
            descMono
          />
        )}
        {certLines.length > 0 && (
          <Row label={t(I18N_KEYS.Mirrors.CERTIFICATE)} desc={certLines} />
        )}
        <Row
          label={t(I18N_KEYS.Mirrors.CHECK)}
          desc={
            probeLines.length > 0
              ? probeLines
              : t(I18N_KEYS.Mirrors.NOT_CHECKED)
          }
          // 宿主不带 mirror.check 时没有「重新检测」按钮：检测过的结果照常显示
          control={
            onCheck !== undefined && (
              <Button
                size="small"
                disabled={checking}
                loading={checking}
                onClick={onCheck}
              >
                {checking
                  ? t(I18N_KEYS.Mirrors.CHECKING)
                  : t(I18N_KEYS.Mirrors.CHECK)}
              </Button>
            )
          }
        />
      </div>
    </div>
  );
}

export function MirrorSettings({
  t,
  Row,
}: {
  t: (key: string) => string;
  Row: MirrorRow;
}): JSX.Element | null {
  const [data, setData] = useState<MirrorSummary | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      // 宿主不带 mirror.get（旧版本 preload）时静默整组隐藏：不调用、不提示
      const api = window.electronAPI?.mirror;
      if (!api?.get) return;
      try {
        const summary = await api.get();
        if (active) setData(summary);
      } catch {
        if (active) message.error(t(I18N_KEYS.Toast.ERROR.LOAD_FAILED));
      }
    })();
    return () => {
      active = false;
    };
  }, [t]);

  const onCheck = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const result = await window.electronAPI?.mirror?.check();
      if (result?.success !== true) {
        throw new Error(result?.error ?? "Mirror check failed");
      }
      // 只有产生了新的检测结果才重新取数；失败的检测不叠第二次提示
      try {
        const summary = await window.electronAPI?.mirror?.get();
        if (summary) setData(summary);
      } catch {
        message.error(t(I18N_KEYS.Toast.ERROR.LOAD_FAILED));
      }
    } catch {
      // 检测失败只提示：检测结果只在日志里展开，界面不渲染错误详情
      message.error(t(I18N_KEYS.Mirrors.CHECK_FAILED));
    } finally {
      setChecking(false);
    }
  };

  // 宿主不带 mirror.check（旧版本 preload）时不渲染「重新检测」按钮：
  // 点了只会提示「检测失败」，而日志里什么都没有；检测结果照常显示
  const canCheck = Boolean(window.electronAPI?.mirror?.check);

  return (
    <MirrorSettingsView
      t={t}
      Row={Row}
      // CSS module 是索引签名类型，这里收窄成分组用到的三个类名
      styles={{
        group: styles.group,
        groupTitle: styles.groupTitle,
        groupCard: styles.groupCard,
      }}
      data={data}
      checking={checking}
      onCheck={canCheck ? () => void onCheck() : undefined}
    />
  );
}
