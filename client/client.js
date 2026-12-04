// 客户端 UI：左侧栏独立页面「穿梭 · 同步中转」。
//
// 结构沿用 ifos-monitor 的做法：整体包在 window.__ModuleLoader__.load 里，
// 内部用 CJS 风格 require('react')，末尾导出 apply / inject。
//
// 设计约束（§7）：
//   · 颜色一律走 --dsw-alias-* 主题变量，不写死
//   · 浏览清单绝不持锁，写操作才持锁
//   · 长任务用「启动 → 轮询 job.status」，不阻塞界面

window.__ModuleLoader__.load({
  id: 'dsh-sync-shuttle',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;

    const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = require('react');

    const PANEL_ID = 'sync-shuttle';
    const CHANNEL = '/sync-shuttle';

    const EP = {
      status: 'status.get',
      settings: 'settings.get',
      credentialsSave: 'credentials.save',
      credentialsClear: 'credentials.clear',
      testConnection: 'connection.test',
      projectsList: 'projects.list',
      projectCreate: 'project.create',
      projectBind: 'project.bind',
      projectDelete: 'project.delete',
      projectKeepPrev: 'project.keepPrev',
      projectCleanResidue: 'project.cleanResidue',
      uploadStart: 'upload.start',
      downloadStart: 'download.start',
      jobStatus: 'job.status',
      lockStatus: 'lock.status',
      configBackups: 'config.backups',
      configBackupNow: 'config.backupNow',
      configRestore: 'config.restore',
      capacityGet: 'capacity.get',
      logsRead: 'logs.read',
      // 百度后端 OAuth
      baiduAuthStart: 'baidu.authStart',
      baiduAuthPoll: 'baidu.authPoll',
      baiduAuthClear: 'baidu.authClear',
      baiduTokenStatus: 'baidu.tokenStatus',
      baiduSaveApp: 'baidu.saveApp',
      baiduAppStatus: 'baidu.appStatus',
      // 运行期切换存储后端
      storageSwitch: 'storage.switch',
      storageStatus: 'storage.status',
    };

    const S = {
      page: {
        padding: '20px 24px',
        maxWidth: '1080px',
        margin: '0 auto',
        color: 'var(--dsw-alias-label-primary, #1f2329)',
        fontFamily: 'inherit',
        // 三个分区共用同一个页面容器宽度：无论哪个 TAB 的内容多长，
        // 都不允许把容器撑宽。配合 S.card 的 maxWidth:100% 一起生效。
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        overflowX: 'hidden',
      },
      header: { display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' },
      h1: { fontSize: '20px', fontWeight: 600, margin: 0 },
      h2: { fontSize: '15px', fontWeight: 600, margin: '0 0 12px' },
      card: {
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
        border: '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
        borderRadius: '10px',
        padding: '16px',
        marginBottom: '14px',
        // 卡片宽度一律由外层容器决定，绝不被内部长内容撑宽。
        // 否则日志页的 <pre> 长行会把整页撑得比其它页宽 —— 之前正是这个问题。
        boxSizing: 'border-box',
        maxWidth: '100%',
        minWidth: 0,
        overflowWrap: 'anywhere',
      },
      row: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px', flexWrap: 'wrap' },
      label: { minWidth: '96px', color: 'var(--dsw-alias-label-secondary, #4e5969)', fontSize: '13px' },
      input: {
        flex: 1,
        minWidth: '220px',
        padding: '7px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2, #d0d3d9)',
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
        color: 'var(--dsw-alias-label-primary, #1f2329)',
        fontSize: '13px',
        fontFamily: 'inherit',
      },
      btn: {
        padding: '6px 14px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
        background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)',
        color: 'var(--dsw-alias-label-primary, #1f2329)',
        fontSize: '13px',
        cursor: 'pointer',
      },
      btnPrimary: {
        padding: '6px 14px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-brand-primary, #165dff)',
        background: 'var(--dsw-alias-brand-primary, #165dff)',
        color: '#fff',
        fontSize: '13px',
        cursor: 'pointer',
      },
      btnDanger: {
        padding: '6px 14px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-state-error-primary, #f53f3f)',
        background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary, #f53f3f)',
        fontSize: '13px',
        cursor: 'pointer',
      },
      note: { color: 'var(--dsw-alias-label-tertiary, #86909c)', fontSize: '12px' },
      // 参数卡片内的分组小标题（通用 / 分卷 / 后端专属）
      groupTitle: {
        fontSize: '12px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-tertiary, #86909c)',
        margin: '14px 0 6px',
        paddingBottom: '4px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, #f0f1f4)',
      },
      // 「来源」小标注：跟在参数值后面，鼠标悬停才出气泡说明。
      // 用虚线底边暗示「这里可以悬停」，不占额外宽度。
      srcBadge: {
        fontSize: '11px',
        color: 'var(--dsw-alias-label-tertiary, #86909c)',
        borderBottom: '1px dashed var(--dsw-alias-border-l2, #d0d3d9)',
        cursor: 'help',
        whiteSpace: 'nowrap',
      },
      err: { color: 'var(--dsw-alias-state-error-primary, #f53f3f)', fontSize: '12px', whiteSpace: 'pre-wrap' },
      ok: { color: 'var(--dsw-alias-brand-primary, #165dff)', fontSize: '12px' },
      chip: {
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: '10px',
        fontSize: '12px',
        border: '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
        color: 'var(--dsw-alias-label-secondary, #4e5969)',
      },
      chipOk: {
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: '10px',
        fontSize: '12px',
        border: '1px solid var(--dsw-alias-brand-primary, #165dff)',
        color: 'var(--dsw-alias-brand-primary, #165dff)',
      },
      chipErr: {
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: '10px',
        fontSize: '12px',
        border: '1px solid var(--dsw-alias-state-error-primary, #f53f3f)',
        color: 'var(--dsw-alias-state-error-primary, #f53f3f)',
      },
      projectCard: {
        border: '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
        borderRadius: '8px',
        padding: '12px 14px',
        marginBottom: '10px',
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
      },
      projectCardUnbound: {
        border: '1px dashed var(--dsw-alias-border-l2, #d0d3d9)',
        borderRadius: '8px',
        padding: '12px 14px',
        marginBottom: '10px',
        background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)',
      },
      projectCardLocalOnly: {
        border: '1px dashed var(--dsw-alias-brand-primary, #165dff)',
        borderRadius: '8px',
        padding: '12px 14px',
        marginBottom: '10px',
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
      },
      bar: {
        height: '6px',
        borderRadius: '3px',
        background: 'var(--dsw-alias-bg-layer-2, #f2f3f5)',
        overflow: 'hidden',
        marginTop: '6px',
      },
      barInner: { height: '100%', background: 'var(--dsw-alias-brand-primary, #165dff)', transition: 'width .2s' },
      // 容量条分档着色（§5）：80% 黄、90% 橙、100% 红
      barWarn: { height: '100%', background: 'var(--dsw-alias-state-warning-primary, #ff7d00)', transition: 'width .2s' },
      barHigh: { height: '100%', background: '#ff9a2e', transition: 'width .2s' },
      barFull: { height: '100%', background: 'var(--dsw-alias-state-error-primary, #f53f3f)', transition: 'width .2s' },
      pre: {
        background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)',
        border: '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
        borderRadius: '6px',
        padding: '10px',
        fontSize: '12px',
        maxHeight: '220px',
        overflow: 'auto',
        // pre-wrap 只按空白折行；日志里的长哈希串/URL 没有空格，
        // 会把容器硬撑宽 —— 这正是「日志页比别的页宽」的原因。
        // 改用 pre-wrap + overflowWrap:anywhere：既保留换行，又能强制断词。
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
        // 不让内容决定宽度：宽度交给父容器，超长内容在框内滚动/折行
        maxWidth: '100%',
        boxSizing: 'border-box',
        margin: 0,
      },
      // 分区切换按钮：宽度由**父容器**的 Grid 列定义决定，而不是靠按钮自己的 width。
      //
      // 为什么不用 flex + width：宿主主题或全局 button 样式可能带 flex:1 /
      // min-width:auto / 或更高的选择器优先级，把按钮上的 width 顶掉，
      // 于是每个按钮按各自内容分配宽度 —— 激活态文字加粗后就肉眼可见地变宽。
      //
      // Grid 的 gridTemplateColumns 定义在父容器上，列宽由容器决定，
      // 子元素无论自身样式怎么写都无法改变列宽（只能溢出被裁剪）。
      // 三条固定 76px 列 + gap，从布局层面保证等宽。
      // ── 分区切换按钮：三个 TAB 平分整行宽度 ────────────────────────
      //
      // 实现：容器 display:flex，每个 TAB 外层包裹层 flex:1 1 0 + minWidth:0。
      //   · flex-grow:1   → 三个平均分配剩余空间
      //   · flex-basis:0  → 不受内容宽度影响（关键：否则文字长的会更宽）
      //   · minWidth:0    → 允许收缩到低于内容宽度，配合 basis:0 才真正等分
      // 按钮再 width:100% 填满包裹层。
      // 于是三个 TAB 恒等宽，且随窗口宽度自适应。
      tabs: {
        display: 'flex',
        flexWrap: 'nowrap',
        gap: '6px',
        marginBottom: '14px',
        alignItems: 'stretch',
        width: '100%',
      },
      // 包裹层：三等分之一。basis:0 是等分的关键，不能用 auto
      tabWrap: {
        flex: '1 1 0',
        minWidth: 0,
        display: 'flex',
      },
      // 按钮：填满包裹层，自身不参与宽度计算
      tab: {
        flex: '1 1 auto',
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        maxWidth: '100%',
        padding: '6px 0',
        margin: 0,
        borderRadius: '6px',
        fontSize: '13px',
        lineHeight: '20px',
        cursor: 'pointer',
        // 未激活也给可见边界，保证三个"方块"一样大、都看得见
        border: '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
        background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)',
        color: 'var(--dsw-alias-label-secondary, #4e5969)',
        textAlign: 'center',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        fontWeight: 500,
      },
      tabActive: {
        flex: '1 1 auto',
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        maxWidth: '100%',
        padding: '6px 0',
        margin: 0,
        borderRadius: '6px',
        fontSize: '13px',
        lineHeight: '20px',
        cursor: 'pointer',
        // 与 tab 完全相同的盒模型，只在颜色上区分选中
        border: '1px solid var(--dsw-alias-brand-primary, #165dff)',
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
        color: 'var(--dsw-alias-brand-primary, #165dff)',
        textAlign: 'center',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        fontWeight: 500,
      },
      // 两个字重故意相同：靠边框颜色 + 背景 + 文字色区分选中，
      // 不用加粗，避免粗体造成的"视觉更宽"
      tabText: { fontWeight: 500 },
      tabActiveText: { fontWeight: 500 },
    };

    function fmtBytes(n) {
      const v = Number(n) || 0;
      if (v < 1024) return `${v} B`;
      const units = ['KB', 'MB', 'GB', 'TB'];
      let x = v / 1024;
      let i = 0;
      while (x >= 1024 && i < units.length - 1) {
        x /= 1024;
        i += 1;
      }
      return `${x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2)} ${units[i]}`;
    }

    /**
     * 配置项来源 → 一句人话 + 可信度等级。
     * 用于「运行参数」卡片每行的小气泡（title 属性，鼠标悬停显示）。
     *
     * 为什么需要标注：卡片上的值来自三个不同的地方，
     * 用户看不出哪项能在这页改、哪项改了要重启。不标就会误以为全能改。
     */
    const SOURCE_INFO = {
      override: {
        badge: '运行时覆盖',
        trust: 'doubtful',
        text: '你在这页改过，存在 runtime-override.json，立即生效（不用重启）。',
      },
      patch: {
        badge: '配置文件',
        trust: 'ok',
        text: '来自 cordis.patch.yml，改完需要重启 DSH 才生效。',
      },
      default: {
        badge: '代码默认值',
        trust: 'doubtful',
        text: '你从未配置过，这是代码里的兜底值，不是服务端的真实情况。',
      },
      adapter: {
        badge: '实际生效',
        trust: 'trusted',
        text: '直接从当前存储适配器读到的真实值，本次传输就按这个执行。',
      },
    };

    /**
     * 一行「标签 + 值」，右侧可带来源小括号，悬停出气泡。
     *
     * @param label  左侧标签
     * @param value  右侧展示值
     * @param source 来源键（override/patch/default/adapter），省略则不加标注
     * @param extra  额外说明，会拼进气泡
     */
    function ParamRow({ label, value, source, extra }) {
      const info = source ? SOURCE_INFO[source] : null;
      const tip = info ? `${info.badge}：${info.text}${extra ? `\n${extra}` : ''}` : extra || '';
      const badgeStyle =
        info && info.trust === 'trusted'
          ? { ...S.srcBadge, color: 'var(--dsw-alias-state-success-primary, #00b42a)' }
          : info && info.trust === 'ok'
            ? { ...S.srcBadge, color: 'var(--dsw-alias-brand-primary, #165dff)' }
            : S.srcBadge;
      return h(
        'div',
        { style: S.row, title: tip },
        h('span', { style: S.label }, label),
        h('span', { style: { fontSize: '13px', wordBreak: 'break-all' } }, value),
        info ? h('span', { style: badgeStyle }, info.badge) : null,
      );
    }

    function fmtTime(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function SyncShuttleIcon() {
      return h(
        'svg',
        {
          width: 18,
          height: 18,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('path', { d: 'M4 8h13l-3-3' }),
        h('path', { d: 'M20 16H7l3 3' }),
      );
    }

    function StatusBar({ status, lock, onRefresh, busy }) {
      const lockText = (() => {
        // 未配置时的提示也要按后端区分：百度后端不是「邮箱」
        if (!status?.configured) {
          return status?.storageKind === 'baidupan'
            ? status?.baidu?.hasCredentials
              ? '百度网盘已授权'
              : '未授权百度网盘'
            : '未配置邮箱';
        }
        if (!lock) return '锁状态未知';
        if (lock.error) return `锁状态异常：${lock.error}`;
        if (lock.isMine) return `🔴 我正在操作（剩 ${Math.ceil((lock.remainingMs || 0) / 1000)} 秒）`;
        if (lock.free) return '🟢 空闲';
        return `🟡 ${lock.holder?.owner || '另一台电脑'} 正在${lock.holder?.op || '操作'}`;
      })();
      return h(
        'div',
        { style: { ...S.card, padding: '10px 14px', display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { style: { fontSize: '13px' } }, lockText),
        h('span', { style: S.note }, `本机 ${status?.machineId || '-'} · ${status?.hostname || ''}`),
        status?.account ? h('span', { style: S.note }, `账号 ${status.account}`) : null,
        h('span', { style: { flex: 1 } }),
        h('button', { style: S.btn, onClick: onRefresh, disabled: busy }, busy ? '刷新中…' : '刷新'),
      );
    }

    function ProjectsTab({
      list,
      status,
      onUpload,
      onDownload,
      onBind,
      onCreate,
      onDelete,
      onKeepPrev,
      onCleanResidue,
      currentJob,
      remoteBusy,
      job,
      onDismissJob,
      onResolveJob,
    }) {
      const projects = list?.projects || [];
      const [newName, setNewName] = useState('');
      const [newDir, setNewDir] = useState('');
      const [bindTarget, setBindTarget] = useState(null);
      const [bindDir, setBindDir] = useState('');
      const [msg, setMsg] = useState(null);

      // 容量卡片的文案随后端而变：
      //   qqmail  → 「邮箱占用」，分母是手填基线（exact=false，必须说明）
      //   baidupan→ 「网盘占用」，分母是 /api/quota 的真实总容量
      // 不能在网盘后端下继续显示「邮箱占用」——那会让人以为在看邮箱。
      const isBaiduBackend = (list?.storageKind || status?.storageKind) === 'baidupan';
      const capTitle = isBaiduBackend ? '网盘占用' : '邮箱占用';

      const capacity = list
        ? `${fmtBytes(list.occupiedBytes)} / ${fmtBytes(list.capacityBytes)}`
        : '-';
      // 容量百分比：80% 黄 / 90% 橙 / 100% 红（§5）
      const capPct =
        list && list.capacityBytes > 0
          ? Math.min(100, Math.round((Number(list.occupiedBytes || 0) / list.capacityBytes) * 100))
          : 0;
      const capBarStyle = capPct >= 100 ? S.barFull : capPct >= 90 ? S.barHigh : capPct >= 80 ? S.barWarn : S.barInner;
      const capHint =
        capPct >= 100
          ? '容量已达上限，上传会被拒绝：请先删除旧项目或调高容量设置'
          : capPct >= 90
            ? '容量接近上限（90% 以上）'
            : capPct >= 80
              ? '容量已用 80% 以上，请注意'
              : '';

      // 口径说明：三种情况完全不同，不能共用一句文案
      const capNote = isBaiduBackend
        ? list?.capacityUsedByAccount !== null && list?.capacityUsedByAccount !== undefined
          ? `ⓘ 分母是整个网盘账号的总容量；账号已用 ${fmtBytes(list.capacityUsedByAccount)}（含与本插件无关的文件）`
          : 'ⓘ 分母是整个网盘账号的总容量（含与本插件无关的文件）'
        : list?.capacityExact === true
          ? 'ⓘ 分母是服务端返回的真实容量'
          : 'ⓘ 仅统计本插件占用（QQ 不提供 QUOTA 接口，真实用量请查网页版）';

      return h(
        'div',
        null,
        h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, capTitle),
          h(
            'div',
            { style: S.row },
            h('span', { style: { fontSize: '13px' } }, capacity),
            h('span', { style: S.note }, capNote),
          ),
          list && list.capacityBytes > 0
            ? h(
                'div',
                { style: S.bar },
                h('div', { style: { ...capBarStyle, width: `${capPct}%` } }),
              )
            : null,
          capHint ? h('div', { style: { ...S.note, marginTop: '4px' } }, `${capPct}% · ${capHint}`) : null,
          list?.recovered
            ? h(
                'div',
                { style: S.ok },
                `已从 ${fmtTime(list.recovered.at)} 的远端备份恢复本机配置（${list.recovered.count} 个项目）`,
              )
            : null,
          list?.remoteError
            ? h('div', { style: S.err }, `读取远端失败：${list.remoteError.message}`)
            : null,
        ),

        // ── 当前任务面板（上传/下载进度、口令/确认、结果报告）
        // 上传下载已并入项目清单，任务面板放在清单上方常驻展示
        job ? h('div', { style: { marginBottom: '14px' } }, h(JobPanel, { job, onDismiss: onDismissJob, onResolve: onResolveJob })) : null,
        job && job.status === 'done' && job.result
          ? h(
              'div',
              { style: S.card },
              h('h2', { style: S.h2 }, job.kind === 'upload' ? '上传完成' : '下载完成'),
              job.kind === 'download'
                ? h('div', { style: { fontSize: '13px' } }, `目标目录：${job.result.targetDir}`)
                : h(
                    'div',
                    { style: { fontSize: '13px' } },
                    `${job.result.volumes} 卷 · ${fmtBytes(job.result.archiveBytes)} · 回读校验通过`,
                  ),
              job.kind === 'download'
                ? h(
                    'div',
                    { style: { ...S.note, marginTop: '4px' } },
                    `新建 ${job.result.created} / 覆盖 ${job.result.overwritten} / 未变 ${job.result.unchanged ?? 0} / 删除 ${job.result.deleted} 个文件 · ${fmtBytes(job.result.bytes)}`,
                  )
                : h(
                    'div',
                    { style: { ...S.note, marginTop: '4px' } },
                    job.result.cleanMessage || '',
                  ),
              job.result.backupDir
                ? h('div', { style: { ...S.note, marginTop: '4px' } }, `已备份待删文件到：${job.result.backupDir}`)
                : null,
              job.result.skippedVolumes?.length
                ? h('div', { style: { ...S.note, marginTop: '4px' } }, `复用已下载分卷：${job.result.skippedVolumes.length} 卷`)
                : null,
              job.result.missingAfter?.length
                ? h('div', { style: S.err, marginTop: '4px' }, `解包后仍缺少 ${job.result.missingAfter.length} 个文件：${job.result.missingAfter.slice(0, 10).join('、')}`)
                : null,
              job.result.extraAfter?.length
                ? h('div', { style: S.err, marginTop: '4px' }, `解包后仍多余 ${job.result.extraAfter.length} 个文件：${job.result.extraAfter.slice(0, 10).join('、')}`)
                : null,
            )
          : null,

        h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, `项目清单（${projects.length}）`),
          projects.length === 0
            ? h('div', { style: S.note }, '还没有项目。先在下面新建一个，或等另一台电脑上传后在这里刷新。')
            : null,
          projects.map((p) => {
            const style =
              p.state === 'unbound'
                ? S.projectCardUnbound
                : p.state === 'local-only'
                  ? S.projectCardLocalOnly
                  : S.projectCard;
            // 该项目的全部版本（最新在前），用于逐版下载/回滚
            const versions = [p.latest, ...(p.history || [])].filter(Boolean);
            const busyHere = Boolean(currentJob);
            return h(
              'div',
              { key: p.project, style },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
                h('strong', { style: { fontSize: '14px' } }, p.project),
                p.state === 'unbound'
                  ? h('span', { style: S.chip }, '待绑定')
                  : p.state === 'local-only'
                    ? h('span', { style: S.chip }, '未上传')
                    : h('span', { style: S.chipOk }, '已联动'),
                p.latest
                  ? p.latest.status === 'complete'
                    ? h('span', { style: S.chipOk }, '远端完整')
                    : h('span', { style: S.chipErr }, p.latest.status === 'missing' ? `缺第 ${p.latest.missing.join('、')} 卷` : '字节数不符')
                  : null,
                p.latest ? h('span', { style: S.note }, `${p.latest.sizeText} · ${p.latest.volumes} 卷 · ${fmtTime(p.latest.uploadedAt)}`) : null,
                p.latest?.encrypted ? h('span', { style: S.chip }, '加密') : null,
              ),
              h('div', { style: { ...S.note, marginTop: '6px' } }, p.localDir ? `本地：${p.localDir}` : '本地：未绑定'),

              // ── 版本列表：可直接对任意版本下载（历史版即回滚）
              versions.length
                ? h(
                    'div',
                    { style: { marginTop: '8px' } },
                    versions.map((v, i) =>
                      h(
                        'div',
                        {
                          key: v.versionId,
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            flexWrap: 'wrap',
                            padding: '5px 0',
                            borderTop: i === 0 ? 'none' : '1px solid var(--dsw-alias-border-l2, #e5e6eb)',
                          },
                        },
                        i === 0 ? h('span', { style: S.chipOk }, '最新') : h('span', { style: S.chip }, '历史'),
                        h('span', { style: { fontSize: '13px' } }, `${fmtTime(v.uploadedAt)} · ${v.sizeText} · ${v.volumes} 卷`),
                        v.status === 'complete'
                          ? null
                          : h('span', { style: S.chipErr }, v.status === 'missing' ? `缺第 ${(v.missing || []).join('、')} 卷` : '字节数不符'),
                        h('span', { style: { flex: 1 } }),
                        h(
                          'button',
                          {
                            style: S.btn,
                            disabled: !p.bound || busyHere || Boolean(remoteBusy) || v.status !== 'complete',
                            title: !p.bound
                              ? '请先绑定本地目录'
                              : remoteBusy
                                ? '远端正被另一台电脑占用'
                                : v.status !== 'complete'
                                  ? '该版本不完整，无法下载'
                                  : i === 0
                                    ? '下载并镜像覆盖本地目录'
                                    : '回滚到该历史版本',
                            onClick: () => onDownload(p.project, v.versionId),
                          },
                          i === 0 ? '下载并镜像' : '回滚到此版',
                        ),
                      ),
                    ),
                  )
                : null,

              p.keepPrev
                ? h('div', { style: { ...S.note, marginTop: '6px' } }, '└ 已开启「保留上一版」：下次上传后保留最近 2 个版本')
                : null,

              h(
                'div',
                { style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
                p.bound
                  ? h(
                      'button',
                      {
                        style: S.btnPrimary,
                        onClick: () => onUpload(p.project),
                        disabled: busyHere || Boolean(remoteBusy),
                        title: remoteBusy ? '远端正被另一台电脑占用，请等它结束或稍后重试' : '',
                      },
                      '上传新版本',
                    )
                  : null,
                p.state === 'unbound'
                  ? h(
                      'button',
                      { style: S.btnPrimary, onClick: () => { setBindTarget(p.project); setBindDir(''); } },
                      '绑定本地目录',
                    )
                  : h(
                      'button',
                      { style: S.btn, onClick: () => { setBindTarget(p.project); setBindDir(p.localDir || ''); } },
                      '改目录',
                    ),
                h(
                  'button',
                  {
                    style: S.btn,
                    // 开关是「本机偏好」，必须已绑定目录才能改（要落进 projects.json）
                    disabled: !p.bound,
                    title: p.bound ? '下一次上传后生效' : '请先绑定本地目录',
                    onClick: () => onKeepPrev(p.project, !p.keepPrev),
                  },
                  p.keepPrev ? '✓ 保留上一版' : '保留上一版',
                ),
                h('button', { style: S.btn, onClick: () => onCleanResidue(p.project) }, '清理残留'),
                h('button', { style: S.btnDanger, onClick: () => onDelete(p.project) }, '删除'),
              ),
            );
          }),
          bindTarget
            ? h(
                'div',
                { style: { ...S.card, background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)' } },
                h('div', { style: { fontSize: '13px', marginBottom: '8px' } }, `为「${bindTarget}」绑定本地目录`),
                h('input', {
                  style: S.input,
                  value: bindDir,
                  placeholder: '例如 D:\\同步\\照片',
                  onChange: (e) => setBindDir(e.target.value),
                }),
                h(
                  'div',
                  { style: { marginTop: '10px', display: 'flex', gap: '8px' } },
                  h(
                    'button',
                    {
                      style: S.btnPrimary,
                      onClick: async () => {
                        const r = await onBind(bindTarget, bindDir);
                        setMsg(r);
                        if (r?.ok) setBindTarget(null);
                      },
                    },
                    '保存',
                  ),
                  h('button', { style: S.btn, onClick: () => setBindTarget(null) }, '取消'),
                ),
              )
            : null,
        ),

        h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, '新建项目'),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.label }, '项目名'),
            h('input', { style: S.input, value: newName, onChange: (e) => setNewName(e.target.value), placeholder: '例如 照片归档' }),
          ),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.label }, '本地目录'),
            h('input', { style: S.input, value: newDir, onChange: (e) => setNewDir(e.target.value), placeholder: '例如 D:\\同步\\照片' }),
          ),
          h(
            'button',
            {
              style: S.btnPrimary,
              onClick: async () => {
                const r = await onCreate(newName.trim(), newDir.trim());
                setMsg(r);
                if (r?.ok) {
                  setNewName('');
                  setNewDir('');
                }
              },
            },
            '创建',
          ),
          msg ? h('div', { style: msg.ok ? S.ok : S.err, marginTop: '8px' }, msg.text) : null,
          h('div', { style: { ...S.note, marginTop: '8px' } }, '项目名区分大小写与全半角，一旦创建不要随意改名。'),
        ),
      );
    }

    /** 各阶段的图标与中文名，用于日志列表。 */
    // 各阶段的进度条颜色：三个阶段视觉上必须能区分
    //   打包 = 蓝、校验和 = 紫、写入 = 绿、回读校验 = 橙
    const STAGE_META = {
      precheck: { icon: '🔍', label: '检查', color: 'var(--dsw-alias-label-tertiary, #86909c)' },
      packing: { icon: '📦', label: '打包', color: 'var(--dsw-alias-brand-primary, #165dff)' },
      'verify-archive': { icon: '🔎', label: '校验归档', color: '#0891b2' },
      hashing: { icon: '#️⃣', label: '校验和', color: '#8b5cf6' },
      uploading: { icon: '⬆️', label: '写入', color: 'var(--dsw-alias-state-success-primary, #00b42a)' },
      downloading: { icon: '⬇️', label: '下载', color: 'var(--dsw-alias-brand-primary, #165dff)' },
      merging: { icon: '🔗', label: '合并', color: '#8b5cf6' },
      planning: { icon: '📋', label: '计算差异', color: 'var(--dsw-alias-label-tertiary, #86909c)' },
      extracting: { icon: '📂', label: '解包', color: 'var(--dsw-alias-state-success-primary, #00b42a)' },
      mirroring: { icon: '🪞', label: '镜像删除', color: 'var(--dsw-alias-state-warning-primary, #ff7d00)' },
      verifying: { icon: '✅', label: '回读校验', color: 'var(--dsw-alias-state-warning-primary, #ff7d00)' },
      cleaning: { icon: '🧹', label: '清理', color: 'var(--dsw-alias-label-tertiary, #86909c)' },
      locking: { icon: '🔒', label: '获取锁', color: 'var(--dsw-alias-label-tertiary, #86909c)' },
      starting: { icon: '⏳', label: '准备', color: 'var(--dsw-alias-label-tertiary, #86909c)' },
      done: { icon: '🎉', label: '完成', color: 'var(--dsw-alias-state-success-primary, #00b42a)' },
      failed: { icon: '❌', label: '失败', color: 'var(--dsw-alias-state-error-primary, #f53f3f)' },
    };

    /**
     * 每个阶段的 index/total 计量单位。
     *
     * 同一组 index/total 字段在不同阶段含义不同，必须按阶段解释：
     *   packing → 文件数；hashing / uploading / verifying / downloading → 卷数。
     * 没有列出的阶段（merging / extracting / mirroring / planning）不报 index，
     * 界面只显示字节进度。
     */
    const STAGE_UNIT = {
      packing: '文件',
      hashing: '卷',
      uploading: '卷',
      verifying: '卷',
      downloading: '卷',
    };

    /**
     * 一次上传会依次经过的阶段，用于按顺序画多条进度条。
     *
     * ⚠️ verify-archive 不能漏：它是打包之后把归档完整读一遍 + 逐个条目
     *    重算 CRC32 的那一步（约等于打包耗时的 1/3）。早先没有这个阶段，
     *    界面上就是「打包 100% 之后静止好几秒」，用户以为卡住了。
     */
    const UPLOAD_STAGE_ORDER = ['packing', 'verify-archive', 'hashing', 'uploading', 'verifying'];
    /**
     * 下载经历的阶段，按实际执行顺序。
     *
     * ⚠️ 这里必须列全，否则后面的阶段即使上报了 percent 也不会画进度条。
     *    早先只列了 downloading / verifying，而 merging（拼包+整包哈希）、
     *    extracting（解包几万个文件）、mirroring（删除多余文件）才是
     *    真正耗时的三步 —— 它们当时完全没有进度可看。
     *
     * planning 也列进来：它要读归档索引 + 扫本地目录做差异比对，
     * 大目录下同样要几秒。
     */
    const DOWNLOAD_STAGE_ORDER = [
      'downloading',
      'merging',
      'planning',
      'extracting',
      'mirroring',
      'verifying',
      'done',
    ];

    function JobPanel({ job, onDismiss, onResolve }) {
      const [pass, setPass] = useState('');
      if (!job) return null;
      const isRunning = job.status === 'running';
      const color =
        job.status === 'failed'
          ? S.err
          : job.status === 'done'
            ? S.ok
            : { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, #4e5969)' };
      const needCode = job.status === 'need-input' ? job.error?.code : null;

      // 阶段名与图标
      const meta = STAGE_META[job.stage] || { icon: '•', label: job.stage || '' };
      // 日志倒序展示（最新的在上），更符合"看进度"的直觉
      const logs = (job.log || []).slice().reverse();

      // 当前正在处理的文件（只有打包阶段会上报）。
      // 从当前阶段的信息里取，没有就空字符串 —— 其余阶段不显示这一行。
      const currentFile = job.stages?.[job.stage]?.currentFile || '';

      return h(
        'div',
        { style: S.card },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('strong', null, job.kind === 'upload' ? '上传' : '下载'),
          h('span', { style: S.note }, job.project),
          job.status === 'done'
            ? h('span', { style: S.chipOk }, '完成')
            : job.status === 'failed'
              ? h('span', { style: S.chipErr }, '失败')
              : job.status === 'need-input'
                ? h('span', { style: S.chip }, '待操作')
                : h('span', { style: S.chip }, `${meta.icon} ${meta.label}`),
          h('span', { style: { flex: 1 } }),
          h('span', { style: S.note }, job.elapsedText),
          h('button', { style: S.btn, onClick: onDismiss }, '收起'),
        ),

        // 当前状态一行（进度在跑时这行会不断刷新）
        h('div', { style: { ...color, marginTop: '8px' } }, job.message),

        // 「正在处理」单独一行，等宽字体 + 单行省略。
        // 不并进上面的 message：文件名长短不一，混在状态句子里会把整行撑歪、
        // 也会让原本稳定的文案每次刷新都跳动。
        isRunning && currentFile
          ? h(
              'div',
              {
                style: {
                  ...S.note,
                  marginTop: '4px',
                  fontFamily: 'ui-monospace, Consolas, monospace',
                  fontSize: '11px',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  direction: 'rtl',   // 长路径省略开头而不是结尾（保留文件名）
                  textAlign: 'left',
                },
                title: currentFile,
              },
              currentFile,
            )
          : null,

        // ── 分阶段进度条 ────────────────────────────────────────────
        // 一次上传会依次经历 打包 → 校验和 → 写入 → 回读校验，
        // 每段的目标不同（字节数 vs 卷数），所以各画一条、各用一种颜色。
        // 已达成的阶段保留满格灰条，当前阶段用高亮色，未开始的阶段不显示。
        (() => {
          const order = job.kind === 'upload' ? UPLOAD_STAGE_ORDER : DOWNLOAD_STAGE_ORDER;
          const stages = job.stages || {};
          const rows = [];
          for (const key of order) {
            const info = stages[key];
            if (!info) continue;
            const sm = STAGE_META[key] || { icon: '•', label: key, color: '#86909c' };
            const pct = Math.max(0, Math.min(100, Number(info.percent) || 0));
            // 是否当前正在进行的阶段
            const isCurrent = job.stage === key;
            const isDoneSoFar = pct >= 100;
            const barBg = job.status === 'failed' && isCurrent
              ? 'var(--dsw-alias-state-error-primary, #f53f3f)'
              : isDoneSoFar
                ? 'var(--dsw-alias-state-success-primary, #00b42a)'
                : sm.color;
            // 副标题：数量进度或字节进度，有哪个显示哪个。
            //
            // ⚠️ 单位必须按阶段取。index/total 在不同阶段含意不同：
            //    packing     → 文件数（37739 个文件）
            //    hashing/uploading/verifying → 卷数（5 卷）
            //    downloading → 卷数
            //    其它（merging/extracting/mirroring）→ 不报 index，走字节口径
            // 早先一律写成「卷」，于是打包阶段会显示「1234/37739 卷」，
            // 把一个 5 卷的包说成三万七千卷。
            const bits = [];
            if (typeof info.index === 'number' && typeof info.total === 'number' && info.total > 0) {
              bits.push(`${info.index}/${info.total} ${STAGE_UNIT[key] || '项'}`);
            }
            if (typeof info.doneBytes === 'number' && typeof info.totalBytes === 'number' && info.totalBytes > 0) {
              bits.push(`${fmtBytes(info.doneBytes)} / ${fmtBytes(info.totalBytes)}`);
            }
            bits.push(`${pct}%`);
            // 速率与剩余时间：只在进行中的阶段显示，且仅在拿到值时才加。
            // 这两个数字让用户能判断「还在动」还是「真卡住了」，
            // 对打包这种动辄几分钟的阶段尤其重要。
            if (isCurrent && info.rate && info.rate !== '-') bits.push(info.rate);
            if (isCurrent && info.eta) bits.push(`剩 ${info.eta}`);
            rows.push(
              h(
                'div',
                { key, style: { marginTop: '8px' } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '3px' } },
                  h('span', { style: { fontSize: '12px', opacity: isCurrent ? 1 : 0.6 } }, `${sm.icon} ${sm.label}`),
                  h('span', { style: { flex: 1 } }),
                  h(
                    'span',
                    { style: { ...S.note, opacity: isCurrent ? 1 : 0.6 } },
                    bits.join(' · '),
                  ),
                  isDoneSoFar ? h('span', { style: { ...S.chipOk, fontSize: '11px' } }, '✓') : null,
                ),
                h(
                  'div',
                  { style: { ...S.bar, height: '5px' } },
                  h('div', {
                    style: {
                      height: '100%',
                      width: `${pct}%`,
                      background: barBg,
                      borderRadius: '3px',
                      transition: 'width .2s',
                      // 非当前阶段整体淡化，避免抢注意力
                      opacity: isCurrent ? 1 : 0.55,
                    },
                  }),
                ),
              ),
            );
          }
          return rows.length ? h('div', { style: { marginTop: '4px' } }, rows) : null;
        })(),
        // 加密支持已移除（方案 A3），不再有口令输入分支。
        needCode === 'NEED_CONFIRM'
          ? h(
              'div',
              { style: { ...S.card, background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)', marginTop: '10px' } },
              h('div', { style: S.err }, job.error?.message || '需要确认'),
              job.error?.plan
                ? h(
                    'div',
                    { style: { ...S.note, marginTop: '6px' } },
                    `将写入 ${job.error.plan.incomingFiles} 个文件，覆盖 ${job.error.plan.toOverwrite} 个，删除 ${job.error.plan.toDeleteCount} 个（${fmtBytes(job.error.plan.toDeleteBytes)}）`,
                    job.error.plan.toDelete?.length
                      ? h(
                          'div',
                          { style: { marginTop: '4px', wordBreak: 'break-all' } },
                          `将删除：${job.error.plan.toDelete.slice(0, 30).join('、')}${job.error.plan.toDeleteCount > 30 ? ' …' : ''}`,
                        )
                      : null,
                  )
                : null,
              h(
                'div',
                { style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
                h('button', { style: S.btnPrimary, onClick: () => onResolve({ confirm: true }) }, '确认镜像覆盖'),
                h(
                  'button',
                  { style: S.btn, onClick: () => onResolve({ confirm: true, backupBeforeDelete: true }) },
                  '先备份再覆盖',
                ),
                h('button', { style: S.btn, onClick: onDismiss }, '取消'),
              ),
            )
          : null,
        // ── 分阶段日志：最新的在最上面，带阶段图标与时间
        logs.length
          ? h(
              'div',
              { style: { ...S.pre, marginTop: '10px', maxHeight: '260px', padding: '8px 10px' } },
              logs.map((l, i) => {
                const lm = STAGE_META[l.stage] || { icon: '•', label: '' };
                const time = l.at ? String(l.at).slice(11, 19) : '';
                // 进度行淡化，里程碑行加重：一眼能扫出"到哪一步了"
                const isProgress = l.progress || /（\d+%）$/.test(l.message || '');
                return h(
                  'div',
                  {
                    key: `${l.at}-${i}`,
                    style: {
                      display: 'flex',
                      gap: '8px',
                      alignItems: 'baseline',
                      padding: '1px 0',
                      opacity: isProgress ? 0.55 : 1,
                      // 最新一条（倒序后的第 0 条）稍作强调
                      fontWeight: i === 0 && !isProgress ? 600 : 400,
                    },
                  },
                  h('span', { style: { color: 'var(--dsw-alias-label-tertiary, #86909c)', flex: '0 0 auto' } }, time),
                  h('span', { style: { flex: '0 0 auto', width: '16px', textAlign: 'center' } }, lm.icon),
                  h('span', { style: { flex: 1, wordBreak: 'break-word' } }, l.message),
                  l.repeat && l.repeat > 1
                    ? h('span', { style: { ...S.chip, flex: '0 0 auto', marginLeft: '4px' } }, `×${l.repeat}`)
                    : null,
                );
              }),
            )
          : null,
      );
    }

    /**
     * 日志分区：查看本机运行日志。
     *
     * 后端 logs.read 已做脱敏（授权码、完整邮箱地址不会出现在日志里，见 lib/log.js），
     * 所以这里直接展示即可。默认看最近 1 天，可切 3/7 天。
     */
    function LogsTab({ onLoad, status }) {
      const [days, setDays] = useState(1);
      const [logs, setLogs] = useState(null);
      const [loading, setLoading] = useState(false);
      const [err, setErr] = useState(null);
      const [autoRefresh, setAutoRefresh] = useState(false);

      const load = useCallback(
        async (d) => {
          setLoading(true);
          setErr(null);
          const r = await onLoad(d);
          setLoading(false);
          if (r.ok) setLogs(r.value?.logs || []);
          else setErr(r.text);
        },
        [onLoad],
      );

      // 首次进入即加载
      useEffect(() => {
        load(days);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      // 自动刷新（每 5 秒）
      useEffect(() => {
        if (!autoRefresh) return undefined;
        const t = setInterval(() => load(days), 5000);
        return () => clearInterval(t);
      }, [autoRefresh, days, load]);

      const totalLines = (logs || []).reduce((s, d) => s + (d.lines?.length || 0), 0);

      return h(
        'div',
        null,
        h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, '运行日志'),
          h(
            'div',
            { style: { ...S.row } },
            h('span', { style: S.label }, '时间范围'),
            ...[1, 3, 7].map((d) =>
              h(
                'button',
                {
                  key: d,
                  type: 'button',
                  style: days === d ? S.btnPrimary : S.btn,
                  onClick: () => {
                    setDays(d);
                    load(d);
                  },
                },
                `最近 ${d} 天`,
              ),
            ),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              { type: 'button', style: S.btn, onClick: () => load(days), disabled: loading },
              loading ? '刷新中…' : '刷新',
            ),
            h(
              'button',
              {
                type: 'button',
                style: autoRefresh ? S.btnPrimary : S.btn,
                onClick: () => setAutoRefresh((v) => !v),
              },
              autoRefresh ? '⏸ 停止自动刷新' : '▶ 自动刷新（5s）',
            ),
          ),
          h(
            'div',
            { style: { ...S.note, marginTop: '6px' } },
            status?.dataDir
              ? `日志目录：${status.dataDir}\\logs · 保留 14 天，单文件上限 50 MB`
              : '保留 14 天，单文件上限 50 MB',
          ),
          h(
            'div',
            { style: { ...S.note, marginTop: '2px' } },
            'ⓘ 日志已脱敏：不会记录授权码、完整邮箱地址与加密口令。',
          ),
          err ? h('div', { style: { ...S.err, marginTop: '8px' } }, err) : null,
        ),

        logs
          ? logs.length === 0
            ? h('div', { style: S.card }, h('div', { style: S.note }, '还没有日志'))
            : logs.map((d) =>
                h(
                  'div',
                  { key: d.date, style: S.card },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' } },
                    h('h2', { style: { ...S.h2, margin: 0 } }, d.date),
                    h('span', { style: S.chip }, `${d.lines?.length || 0} 行`),
                    h('span', { style: { flex: 1 } }),
                    d.lines?.length
                      ? h(
                          'button',
                          {
                            type: 'button',
                            style: S.btn,
                            onClick: () => {
                              // 复制当天日志到剪贴板，便于贴给别人排查
                              try {
                                navigator.clipboard.writeText(d.lines.join('\n'));
                              } catch {
                                /* 剪贴板不可用时忽略 */
                              }
                            },
                          },
                          '复制',
                        )
                      : null,
                  ),
                  d.lines?.length
                    ? h(
                        'pre',
                        { style: { ...S.pre, maxHeight: '420px' } },
                        d.lines.join('\n'),
                      )
                    : h('div', { style: S.note }, '这一天没有日志'),
                ),
              )
          : null,
        totalLines > 0
          ? h('div', { style: { ...S.note, marginTop: '4px' } }, `共 ${totalLines} 行`)
          : null,
      );
    }

    /**
     * AppKey / SecretKey 填写卡片。
     *
     * 存到本机 credentials.json（600），不是环境变量——原因见后端
     * baidu.saveApp 的注释：process.env 改动不持久，setx 要重启且进注册表明文。
     *
     * 安全：SecretKey 只以 password 输入框呈现，保存后不再回显；
     * 状态里只显示 AppKey 尾 4 位供用户确认，SecretKey 连尾号都不显示。
     */
    function AppKeyForm({ status, call, onSaved }) {
      const [appKey, setAppKey] = useState('');
      const [appSecret, setAppSecret] = useState('');
      const [msg, setMsg] = useState(null);
      const [busy, setBusy] = useState(false);
      const [appStatus, setAppStatus] = useState(null);

      const loadStatus = useCallback(async () => {
        const r = await call(EP.baiduAppStatus);
        if (r.ok) setAppStatus(r.value);
      }, [call]);

      useEffect(() => {
        loadStatus();
      }, [loadStatus]);

      const save = useCallback(async () => {
        setBusy(true);
        setMsg(null);
        const r = await call(EP.baiduSaveApp, {
          appKey: appKey.trim(),
          appSecret: appSecret.trim(),
        });
        setBusy(false);
        if (!r.ok) {
          setMsg({ ok: false, text: r.text });
          return;
        }
        setMsg({ ok: true, text: r.value?.message || '已保存' });
        // 保存后立刻清空输入框（SecretKey 不该留在内存/DOM 里）
        setAppKey('');
        setAppSecret('');
        await loadStatus();
        onSaved?.();
      }, [appKey, appSecret, call, loadStatus, onSaved]);

      const ready = Boolean(appStatus?.hasAppKey && appStatus?.hasAppSecret);
      const src = appStatus?.source;

      return h(
        'div',
        { style: { marginBottom: '12px' } },

        // 已配置时的状态提示
        ready
          ? h(
              'div',
              { style: { ...S.ok, marginBottom: '8px' } },
              `AppKey / SecretKey 已配置（尾号 ${appStatus.appKeyTail}）` +
                (src === 'env' ? '，来源：环境变量' : '，来源：本机 credentials.json'),
            )
          : h(
              'div',
              { style: { ...S.err, marginBottom: '8px' } },
              '还没配置 AppKey / SecretKey，无法发起授权。',
            ),

        // 输入区（未配置时必填；已配置时可覆盖）
        h(
          'div',
          { style: S.row },
          h('span', { style: S.label }, 'AppKey'),
          h('input', {
            style: S.input,
            value: appKey,
            onChange: (e) => setAppKey(e.target.value),
            placeholder: ready ? '留空 = 不修改' : '32 位字母数字',
            autoComplete: 'off',
            spellCheck: false,
          }),
        ),
        h(
          'div',
          { style: S.row },
          h('span', { style: S.label }, 'SecretKey'),
          h('input', {
            style: S.input,
            type: 'password',
            value: appSecret,
            onChange: (e) => setAppSecret(e.target.value),
            placeholder: ready ? '留空 = 不修改' : '32 位字母数字',
            autoComplete: 'new-password',
          }),
        ),

        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              style: busy || !appKey.trim() || !appSecret.trim() ? { ...S.btn, opacity: 0.5 } : S.btnPrimary,
              disabled: busy || !appKey.trim() || !appSecret.trim(),
              onClick: save,
            },
            busy ? '保存中…' : '保存 AppKey',
          ),
        ),

        msg ? h('div', { style: msg.ok ? S.ok : S.err, marginTop: '8px' }, msg.text) : null,

        h(
          'div',
          { style: { ...S.note, marginTop: '8px' } },
          '在百度网盘开放平台控制台 → 应用详情 → 「凭证」页复制 AppKey 与 SecretKey。' +
            '只保存到本机 credentials.json（权限 600，不进配置、不进 git），不会写进环境变量——' +
            '环境变量的改动在进程重启后就丢了，且 setx 会把凭据明文留在注册表里。',
        ),
      );
    }

    /**
     * 存储后端切换卡片。
     *
     * ⚠️ 只换后端，**不迁移数据**。切换后旧后端的数据还在原处，
     *    但新后端是空的——必须显式告知，否则用户会以为数据丢了。
     */
    function StorageCard({ status, call, onSwitched }) {
      const cur = status?.storageKind || 'qqmail';
      const kinds = status?.storageKinds || [
        { id: 'qqmail', label: 'QQ 邮箱（IMAP）' },
        { id: 'baidupan', label: '百度网盘（官方 API）' },
      ];
      const [pick_, setPick] = useState(cur);
      const [appName, setAppName] = useState(status?.baidu?.appName || '');
      const [msg, setMsg] = useState(null);
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        setPick(cur);
        setAppName(status?.baidu?.appName || '');
      }, [cur, status?.baidu?.appName]);

      const changed = pick_ !== cur;
      const needAppName = pick_ === 'baidupan' && !appName.trim();

      const doSwitch = useCallback(async () => {
        setBusy(true);
        setMsg(null);
        const r = await call(EP.storageSwitch, {
          storageKind: pick_,
          baiduAppName: appName.trim(),
        });
        setBusy(false);
        if (!r.ok) {
          setMsg({ ok: false, text: r.text });
          return;
        }
        setMsg({ ok: true, text: r.value?.note || '已切换' });
        onSwitched?.();
      }, [appName, call, onSwitched, pick_]);

      // 各后端的就绪状态：切换前先看红绿，避免切到没配好的后端。
      // 键名是 baidu（status.get 的返回），不是 baidupan —— 后者只存在于 storage.status 里，
      // 写错会导致这里恒为 false，百度按钮永远显示「未授权」。
      const qqReady = Boolean(status?.qqmail?.configured);
      const bdReady = Boolean(status?.baidu?.hasCredentials);

      return h(
        'div',
        { style: S.card },
        h('h2', { style: S.h2 }, '存储后端'),

        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' } },
          kinds.map((k) =>
            h(
              'button',
              {
                key: k.id,
                style: pick_ === k.id ? S.btnPrimary : S.btn,
                onClick: () => setPick(k.id),
                title:
                  k.id === 'qqmail'
                    ? qqReady ? '已配置' : '未配置凭据'
                    : bdReady ? '已授权' : '未授权',
              },
              `${k.label}${k.id === cur ? '（当前）' : ''}`,
            ),
          ),
        ),

        // 选百度时要求填应用名
        pick_ === 'baidupan'
          ? h(
              'div',
              { style: S.row },
              h('span', { style: S.label }, '应用名称'),
              h('input', {
                style: S.input,
                value: appName,
                onChange: (e) => setAppName(e.target.value),
                placeholder: '你在百度开放平台创建应用时填的名字，例如 SyncShuttle',
              }),
            )
          : null,

        // 当前后端 vs 待切换后端的数据说明
        changed
          ? h(
              'div',
              { style: { ...S.note, marginBottom: '8px', color: 'var(--dsw-alias-label-warning, #b8860b)' } },
              `即将从「${kinds.find((k) => k.id === cur)?.label || cur}」切到「${
                kinds.find((k) => k.id === pick_)?.label || pick_
              }」。` +
                '切换不会删除旧后端的数据，但新后端是空的——需要在新后端重新上传一次才能看到项目。',
            )
          : h(
              'div',
              { style: { ...S.note, marginBottom: '8px' } },
              `当前后端：${kinds.find((k) => k.id === cur)?.label || cur}` +
                (status?.storageInfo?.volumeBytes
                  ? `，分卷 ${Math.round(status.storageInfo.volumeBytes / 1024 / 1024)} MiB`
                  : ''),
            ),

        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              style: busy || !changed || needAppName ? { ...S.btn, opacity: 0.5 } : S.btnPrimary,
              disabled: busy || !changed || needAppName,
              onClick: doSwitch,
            },
            busy ? '切换中…' : changed ? '切换到此后端' : '已是当前后端',
          ),
        ),

        msg ? h('div', { style: msg.ok ? S.ok : S.err, marginTop: '8px' }, msg.text) : null,

        h(
          'div',
          { style: { ...S.note, marginTop: '10px' } },
          '切换立即生效，不需要重启 DSH。选择会保存在本机 runtime-override.json，' +
            '重启后仍然记得（优先级高于 profile 的 cordis.patch.yml）。',
        ),
      );
    }

    /**
     * 百度网盘授权卡片（设备码模式）。
     *
     * 流程：点「开始授权」→ 后端申请设备码 → 界面展示用户码
     *      → 用户去网页/手机输入 → 界面每 interval 秒轮询一次 → 成功后刷新
     *
     * 为什么轮询在前端而不是后端长轮询：
     *   · 授权可能要几分钟，后端长连接会占住一次 RPC
     *   · 用户可能随时取消，前端控制节奏更容易停
     */
    function BaiduAuthCard({ status, onDone, call }) {
      const [phase, setPhase] = useState('idle'); // idle | waiting | success | error
      const [info, setInfo] = useState(null); // { userCode, verificationUrl, qrcodeContent, interval, expiresIn }
      const [msg, setMsg] = useState(null);
      const [elapsed, setElapsed] = useState(0);
      const timerRef = useRef(null);
      const tickRef = useRef(null);

      const stop = useCallback(() => {
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        if (tickRef.current) {
          clearInterval(tickRef.current);
          tickRef.current = null;
        }
      }, []);

      useEffect(() => stop, [stop]);

      const start = useCallback(async () => {
        stop();
        setPhase('waiting');
        setMsg({ ok: true, text: '正在申请设备码…' });
        setElapsed(0);

        const r = await call(EP.baiduAuthStart);
        if (!r.ok) {
          setPhase('error');
          setMsg({ ok: false, text: r.text });
          return;
        }
        const v = r.value;
        setInfo(v);
        setMsg({ ok: true, text: `请在 5 分钟内完成授权（用户码 ${v.userCode}）` });

        // 秒表（显示已等待多久）
        const startedAt = Date.now();
        tickRef.current = setInterval(() => {
          setElapsed(Math.floor((Date.now() - startedAt) / 1000));
        }, 1000);

        // 按后端给的 interval 轮询（实测要求 >=5 秒）
        const iv = Math.max(5, Number(v.interval) || 5) * 1000;
        timerRef.current = setInterval(async () => {
          const pr = await call(EP.baiduAuthPoll, { deviceCode: v.deviceCode });
          if (!pr.ok) {
            // 单次失败不立刻放弃（网络抖动），继续轮询
            setMsg({ ok: false, text: pr.text });
            return;
          }
          const pv = pr.value;
          if (pv.state === 'success') {
            stop();
            setPhase('success');
            setMsg({ ok: true, text: `授权成功，token 有效期 ${pv.token?.expiresInDays || 30} 天` });
            onDone?.();
          } else if (pv.state === 'expired') {
            stop();
            setPhase('error');
            setMsg({ ok: false, text: pv.message || '授权已过期，请重新开始' });
          } else {
            setMsg({ ok: true, text: pv.message || '等待授权…' });
          }
        }, iv);
      }, [call, onDone, stop]);

      const cancel = useCallback(() => {
        stop();
        setPhase('idle');
        setInfo(null);
        setMsg(null);
      }, [stop]);

      const b = status?.baidu || {};
      const configured = b.hasCredentials;
      // 没有 AppKey/SecretKey 就发不出授权请求 —— 按钮据此禁用
      const appReady = Boolean(b.hasAppKey);

      return h(
        'div',
        { style: S.card },
        h('h2', { style: S.h2 }, '百度网盘授权'),

        // 当前状态
        h(
          'div',
          { style: { ...S.note, marginBottom: '10px' } },
          configured
            ? `已授权（AppName: ${b.appName || '-'}），token 剩余 ` +
              (b.expiresAt ? `${Math.max(0, Math.round((b.expiresAt - Date.now()) / 86400000))} 天` : '未知')
            : '未授权。需要先在百度网盘开放平台创建应用，拿到 AppKey / SecretKey。',
        ),

        // AppKey / SecretKey 配置区
        // 顺序放在「开始授权」之前：没有 AppKey 根本发不出授权请求
        h(AppKeyForm, { status, call, onSaved: onDone }),

        // 开始授权按钮
        phase === 'idle' || phase === 'error'
          ? h(
              'button',
              {
                style: appReady ? S.btnPrimary : { ...S.btn, opacity: 0.5 },
                disabled: !appReady,
                onClick: start,
                title: appReady ? '' : '先填 AppKey / SecretKey',
              },
              configured ? '重新授权' : '开始授权',
            )
          : null,

        // 等待授权：展示用户码与验证地址
        phase === 'waiting' && info
          ? h(
              'div',
              { style: { marginTop: '12px' } },
              h(
                'div',
                { style: { ...S.note, marginBottom: '8px' } },
                `已等待 ${elapsed} 秒（用户码 ${info.expiresIn || 300} 秒内有效）`,
              ),
              h(
                'div',
                {
                  style: {
                    padding: '12px',
                    borderRadius: '8px',
                    background: 'var(--dsw-alias-bg-secondary, #f5f6f7)',
                    marginBottom: '10px',
                  },
                },
                h('div', { style: { fontSize: '13px', marginBottom: '6px' } }, '① 打开下面地址：'),
                h(
                  'div',
                  { style: { fontSize: '13px', marginBottom: '12px', wordBreak: 'break-all' } },
                  info.verificationUrl || 'https://openapi.baidu.com/device',
                ),
                h('div', { style: { fontSize: '13px', marginBottom: '6px' } }, '② 输入用户码：'),
                h(
                  'div',
                  {
                    style: {
                      fontSize: '24px',
                      fontWeight: 700,
                      letterSpacing: '3px',
                      fontFamily: 'monospace',
                    },
                  },
                  info.userCode,
                ),
                info.qrcodeContent
                  ? h(
                      'div',
                      { style: { ...S.note, marginTop: '10px', wordBreak: 'break-all' } },
                      `或用手机扫码：${info.qrcodeContent}`,
                    )
                  : null,
              ),
              h('button', { style: S.btn, onClick: cancel }, '取消'),
            )
          : null,

        // 成功提示
        phase === 'success'
          ? h(
              'div',
              { style: { ...S.ok, marginTop: '10px' } },
              msg?.text || '授权成功',
            )
          : null,

        // 普通消息
        msg && phase !== 'success'
          ? h('div', { style: msg.ok ? { ...S.note, marginTop: '8px' } : { ...S.err, marginTop: '8px' } }, msg.text)
          : null,

        // 说明
        h(
          'div',
          { style: { ...S.note, marginTop: '12px' } },
          'AppKey / SecretKey 在百度网盘开放平台控制台的「凭证」页，' +
            '可以用环境变量 BAIDU_APP_KEY / BAIDU_APP_SECRET 提供（推荐，不落盘）。' +
            '授权后 token 存在本机 credentials.json（不进配置、不进 git）。',
        ),
      );
    }

    function SettingsTab({ settings, sources, onSave, onTest, status, call }) {
      const [account, setAccount] = useState('');
      const [token, setToken] = useState('');
      const [msg, setMsg] = useState(null);
      const [testing, setTesting] = useState(false);
      const [backups, setBackups] = useState(null);
      // B 方案：进设置页时才拉一次百度运行时详情（会顺带一次 /api/quota）。
      // 不放进全局 refresh()，否则每次轮询都会多打一次配额请求。
      const [baiduDetail, setBaiduDetail] = useState(null);

      // 存储后端决定「连接方式」卡片：
      //   qqmail   → 邮箱地址 + 授权码（下面这段原样保留）
      //   baidupan → OAuth 授权（设备码）
      const kind = status?.storageKind || settings?.storageKind || 'qqmail';
      const isBaidu = kind === 'baidupan';

      // 百度运行时详情：只在当前后端是百度时拉一次
      useEffect(() => {
        if (!isBaidu) {
          setBaiduDetail(null);
          return undefined;
        }
        let alive = true;
        call(EP.baiduTokenStatus)
          .then((r) => {
            if (!alive) return;
            if (r?.ok && r.value?.applicable) setBaiduDetail(r.value);
            else setBaiduDetail(null);
          })
          .catch(() => {
            if (alive) setBaiduDetail(null);
          });
        return () => {
          alive = false;
        };
      }, [isBaidu, call]);

      // 百度账号类型：0 普通 / 1 会员 / 2 超级会员
      const VIP_LABEL = { 0: '普通用户', 1: '会员', 2: '超级会员（SVIP）' };

      /**
       * ZIP 压缩级别 → 一句人话。
       * 只列常用的四档，其余（2–5、7–8）直接显示数字，避免编造无意义的描述。
       */
      const LEVEL_TEXT = {
        0: '0 · 不压缩（最快、最大）',
        1: '1 · 极速（默认）',
        6: '6 · 平衡',
        9: '9 · 最小体积',
      };

      /**
       * 「运行参数」按三段渲染：通用 / 分卷 / 后端专属。
       *
       * 为什么分三段而不是按数据来源分：这三段各自回答一个不同的问题
       * —— 「归档怎么做」「切多大」「这个后端有什么特别的」。
       * 来源（override/patch/default）是次要信息，放进 tooltip 就够了，
       * 混进分组反而让同一件事被拆到两处。
       */
      function RenderParams() {
        const src = sources || {};
        const info = status?.storageInfo || null;
        const bd = baiduDetail || null;
        const bdDetail = bd?.detail || null;

        // 分卷大小以 adapter 的实测值为准：settings.volumeBytes 只是兜底，
        // 正常路径下真正决定切分的是 adapter.volumeBytes。
        const volBytes = Number(info?.volumeBytes) || Number(settings.volumeBytes) || 0;
        const volMiB = volBytes ? Math.round(volBytes / (1024 * 1024)) : settings.volumeMiB;
        const volSource = Number(info?.volumeBytes) ? 'adapter' : 'default';
        const maxObj = info?.maxObjectBytes;

        // token 剩余：优先用 ping 拿到的服务器校准值，其次用本地存的 expiresAt
        let tokenText = null;
        const tk = bdDetail?.token;
        if (tk) {
          if (tk.ok && Number.isFinite(tk.remainSec)) {
            const d = Math.floor(tk.remainSec / 86400);
            const hh = Math.floor((tk.remainSec % 86400) / 3600);
            tokenText = `剩余 ${d > 0 ? `${d} 天 ` : ''}${hh} 小时${tk.refreshed ? '（本次已刷新）' : ''}`;
          } else if (tk.expired) {
            tokenText = '已失效，将尝试刷新';
          } else {
            tokenText = '状态未知（' + (tk.reason || '查询失败') + '）';
          }
        } else if (Number(settings?.baidu?.expiresAt) > 0) {
          const ms = Number(settings.baidu.expiresAt) - Date.now();
          tokenText = ms > 0 ? `剩余约 ${Math.floor(ms / 86400000)} 天` : '已过期';
        }

        return h(
          'div',
          null,
          // ① 通用：与后端无关，改哪都一样
          h('div', { style: S.groupTitle }, '通用'),
          h(ParamRow, { label: '归档格式', value: 'ZIP（内置 zip.js，无需 7-Zip）' }),
          h(ParamRow, { label: '分卷命名', value: '<版本>.001 / .002 / …' }),
          h(ParamRow, {
            label: '压缩级别',
            value: LEVEL_TEXT[Number(settings.archiveLevel)] || String(settings.archiveLevel ?? '-'),
            source: src.archiveLevel,
            extra:
              '0 = 不压缩（最快、最大），1 = 极速（默认），6 = 平衡，9 = 最小体积。' +
              '实测 level 1 比 6 快 2.5 倍、归档只大约 4%。' +
              '内容本身已压缩的文件会自动跳过压缩，不受此项影响。',
          }),
          h(ParamRow, {
            label: '数据目录',
            value: settings.dataDir,
            extra: '本机存放临时分卷与下载缓存的位置，不参与同步。',
          }),
          h(ParamRow, {
            label: '锁租期',
            value: `${Math.round(Number(settings.lockTtlMs) / 1000)} 秒`,
            source: src.lockTtlMs,
            extra: '超时未续期才认为对方已退出；判断依据是服务器时钟，不是本机时钟。',
          }),
          h(ParamRow, {
            label: '锁心跳',
            value: `${Math.round(Number(settings.lockHeartbeatMs) / 1000)} 秒`,
            source: src.lockHeartbeatMs,
            extra: '传输过程中每隔这么久续期一次。',
          }),

          // ② 分卷：这两个值都来自 adapter，是本次传输真正在用的数
          h('div', { style: S.groupTitle }, '分卷'),
          h(ParamRow, {
            label: '分卷大小',
            value: `${volMiB} MiB`,
            source: volSource,
            extra: volSource === 'adapter'
              ? '当前存储适配器声明的值，本次传输就按它切。'
              : '未能从适配器读到，回落为配置里的兜底值。',
          }),
          h(ParamRow, {
            label: '单文件上限',
            value: maxObj === null || maxObj === undefined ? '不限' : fmtBytes(maxObj),
            source: info ? 'adapter' : undefined,
            extra: '后端对单个对象的硬限制；分卷大小通常远小于它，所以不会触发。',
          }),

          // ③ 后端专属：只显示当前后端相关的项，避免无关信息干扰
          h('div', { style: S.groupTitle }, isBaidu ? '百度网盘' : 'QQ 邮箱'),
          isBaidu
            ? h(
                'div',
                null,
                h(ParamRow, {
                  label: '应用名称',
                  value: settings.baiduAppName || '（未设置）',
                  source: src.baiduAppName,
                  extra: '第三方应用在网盘里只能有一个目录，路径由它决定。',
                }),
                h(ParamRow, {
                  label: '应用目录',
                  value: bdDetail?.appRoot || (settings.baiduAppName ? `/apps/${settings.baiduAppName}` : '（未创建）'),
                  source: bdDetail?.appRoot ? 'adapter' : undefined,
                  extra: '首次写入时才真正创建，之前不存在是正常的。',
                }),
                h(ParamRow, {
                  label: '账号类型',
                  value: Number.isFinite(bdDetail?.vipType)
                    ? VIP_LABEL[bdDetail.vipType] || `未知（${bdDetail.vipType}）`
                    : bd?.pingOk === false
                      ? '读取失败'
                      : '读取中…',
                  source: bdDetail ? 'adapter' : undefined,
                  extra: '只影响单块大小与单文件上限，不影响能否使用。',
                }),
                h(ParamRow, {
                  label: '单块大小',
                  value: bdDetail?.blockBytes ? fmtBytes(bdDetail.blockBytes) : '—',
                  source: bdDetail?.blockBytes ? 'adapter' : undefined,
                  extra: '上传分片单位。超级会员更大，同样的文件请求数会少很多。',
                }),
                h(ParamRow, {
                  label: '授权令牌',
                  value: tokenText || '—',
                  source: tk ? 'adapter' : undefined,
                  extra: '有效期内不必重新授权；临近过期会自动续期一次。',
                }),
              )
            : h(
                'div',
                null,
                h(ParamRow, {
                  label: 'IMAP 服务器',
                  value: `${settings.imapHost}:${settings.imapPort}`,
                  source: src.imapHost || src.imapPort,
                  extra: '由预设 imapHost / imapPort 决定。',
                }),
                h(ParamRow, {
                  label: '容量基线',
                  value: fmtBytes(settings.capacityBytes),
                  source: src.capacityBytes,
                  extra: '邮箱不提供 QUOTA 接口，这个数是手填的基线，不是服务端上限。',
                }),
              ),
        );
      }

      return h(
        'div',
        null,
        // ① 存储后端切换（放最上面：它是「用哪个后端」的总开关）
        h(StorageCard, {
          status,
          call,
          onSwitched: () => onTest?.('refresh'),
        }),

        // ② 该后端的连接/授权方式
        isBaidu
          ? h(BaiduAuthCard, {
              status,
              call,
              // 授权成功后要求父组件刷新 status（拿到新的 token 剩余有效期）
              onDone: () => onTest?.('refresh'),
            })
          : h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, '邮箱连接'),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.label }, '邮箱地址'),
            h('input', { style: S.input, value: account, onChange: (e) => setAccount(e.target.value), placeholder: '例如 someone@qq.com' }),
          ),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.label }, '授权码'),
            h('input', {
              style: S.input,
              type: 'password',
              value: token,
              onChange: (e) => setToken(e.target.value),
              placeholder: '16 位授权码（不是登录密码）',
            }),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                style: S.btnPrimary,
                onClick: async () => {
                  const r = await onSave(account.trim(), token.trim());
                  setMsg(r);
                  if (r?.ok) setToken('');
                },
              },
              '保存',
            ),
            h(
              'button',
              {
                style: S.btn,
                onClick: async () => {
                  setTesting(true);
                  const r = await onTest();
                  setTesting(false);
                  setMsg(r);
                },
              },
              testing ? '测试中…' : '测试连接',
            ),
          ),
          h(
            'div',
            { style: { ...S.note, marginTop: '10px' } },
            '授权码在邮箱网页版「设置 → 账号 → POP3/IMAP/SMTP 服务」里开启 IMAP 后生成；只显示一次，丢了只能新增一个。' +
              '授权码保存在本机 credentials.json（不进配置、不进 git）。',
          ),
          msg ? h('div', { style: msg.ok ? S.ok : S.err, marginTop: '8px' }, msg.text) : null,
        ),

        h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, '运行参数（只读）'),
          settings ? RenderParams() : h('div', { style: S.note }, '加载中…'),
          h(
            'div',
            { style: { ...S.note, marginTop: '10px' } },
            '悬停带虚线的标注可看该项来自哪一层、可信度如何。' +
              '通用项与后端配置取自 cordis.patch.yml（改完需重启 DSH）；' +
              '存储后端与应用名取自运行时覆盖 runtime-override.json（在这页改立即生效）。',
          ),
        ),

        h(
          'div',
          { style: S.card },
          h('h2', { style: S.h2 }, '远端配置备份'),
          h(
            'div',
            { style: { ...S.note, marginBottom: '8px' } },
            status
              ? `本机身份：${status.machineId || '-'}（${status.hostname || ''}）`
              : '本机身份加载中…',
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                style: S.btn,
                onClick: async () => {
                  const r = await onTest('backupNow');
                  setMsg(r);
                },
              },
              '立即备份',
            ),
            h(
              'button',
              {
                style: S.btn,
                onClick: async () => {
                  const r = await onTest('backups');
                  if (r?.ok) setBackups(r.value?.backups || []);
                  else setMsg(r);
                },
              },
              '查看远端备份列表',
            ),
          ),
          backups
            ? h(
                'div',
                { style: { marginTop: '10px' } },
                backups.length === 0 ? h('div', { style: S.note }, '远端还没有任何配置备份') : null,
                backups.map((b) =>
                  h(
                    'div',
                    { key: `${b.machineId}-${b.seq}`, style: { ...S.row, marginTop: '4px' } },
                    h('span', { style: { fontSize: '13px' } }, `${b.machineId}${b.isMine ? '（本机）' : ''} · ${b.hostname} · ${fmtTime(b.at)}`),
                    h('span', { style: { flex: 1 } }),
                    h(
                      'button',
                      {
                        style: S.btn,
                        onClick: async () => {
                          // 恢复只在「本机备份」上开放：跨机器套用会带来路径全错的绑定表
                          const r = await onTest('restore', { seq: b.seq });
                          if (r?.needConfirm) {
                            const d = r.diff || {};
                            const lines = [
                              `将用 ${fmtTime(r.at)} 的远端备份覆盖当前配置：`,
                              `  将新增：${(d.added || []).length} 个项目${(d.added || []).length ? `（${(d.added || []).join('、')}）` : ''}`,
                              `  将改动：${(d.changed || []).length} 个项目${(d.changed || []).length ? `（${(d.changed || []).join('、')}）` : ''}`,
                              `  将删除：${(d.removed || []).length} 个项目${(d.removed || []).length ? `（${(d.removed || []).join('、')}）` : ''}`,
                              '',
                              '当前配置会先备份为 projects.json.bak-<时间戳>。确定恢复吗？',
                            ];
                            if (!window.confirm(lines.join('\n'))) return;
                            const r2 = await onTest('restore', { seq: b.seq, confirm: true });
                            setMsg(r2?.ok ? { ok: true, text: r2.text } : r2);
                          } else if (r?.ok) {
                            setMsg({ ok: true, text: r.text });
                          } else {
                            setMsg(r);
                          }
                        },
                      },
                      b.isMine ? '从备份恢复' : '恢复（其它机器）',
                    ),
                  ),
                ),
              )
            : null,
          h(
            'div',
            { style: { ...S.note, marginTop: '8px' } },
            '本机配置丢失或损坏时，刷新页面会自动从最近一次备份恢复；远端备份永不覆盖本机合法配置。' +
              '手动「从备份恢复」会先展示差异，确认前不会改动任何文件。',
          ),
        ),
      );
    }

    function SyncShuttlePage({ rpc }) {
      // 只剩「项目」「设置」两个分区：上传/下载已并入项目卡片
      const [tab, setTab] = useState('projects');
      const [status, setStatus] = useState(null);
      const [lock, setLock] = useState(null);
      const [list, setList] = useState(null);
      const [settings, setSettings] = useState(null);
      // 每个配置项来自哪一层（override / patch / default），只用于 tooltip 标注
      const [sources, setSources] = useState({});
      const [job, setJob] = useState(null);
      const [busy, setBusy] = useState(false);
      const pollRef = useRef(null);

      const call = useCallback(
        async (endpoint, payload) => {
          try {
            const r = await rpc(endpoint, payload);
            return r && r.ok ? { ok: true, value: r.value } : { ok: false, text: r?.error?.message || '调用失败', value: null };
          } catch (err) {
            return { ok: false, text: String(err?.message || err), value: null };
          }
        },
        [rpc],
      );

      const refresh = useCallback(async () => {
        setBusy(true);
        const st = await call(EP.status);
        if (st.ok) {
          setStatus(st.value);
          setLock(st.value.lock);
        }
        const ls = await call(EP.projectsList);
        if (ls.ok) setList(ls.value);
        const se = await call(EP.settings);
        if (se.ok) {
          setSettings(se.value.settings);
          setSources(se.value.sources || {});
        }
        setBusy(false);
      }, [call]);

      useEffect(() => {
        refresh();
        return () => {
          if (pollRef.current) clearInterval(pollRef.current);
        };
      }, [refresh]);

      const startPolling = useCallback(
        (jobId) => {
          if (pollRef.current) clearInterval(pollRef.current);
          pollRef.current = setInterval(async () => {
            const r = await call(EP.jobStatus, { jobId });
            if (!r.ok) return;
            setJob(r.value);
            if (['done', 'failed', 'need-input'].includes(r.value.status)) {
              clearInterval(pollRef.current);
              pollRef.current = null;
              if (r.value.status === 'done') refresh();
            }
          }, 800);
        },
        [call, refresh],
      );

      const onUpload = useCallback(
        async (name, extra) => {
          const r = await call(EP.uploadStart, { name, ...(extra || {}) });
          if (!r.ok) {
            setList((prev) => prev);
            window.alert(r.text);
            return;
          }
          setJob({ id: r.value.jobId, kind: 'upload', project: name, status: 'running', stage: 'starting', message: '准备中', percent: 0, log: [] });
          startPolling(r.value.jobId);
        },
        [call, startPolling],
      );

      const onDownload = useCallback(
        async (name, versionId, extra) => {
          const r = await call(EP.downloadStart, { name, versionId, ...(extra || {}) });
          if (!r.ok) {
            window.alert(r.text);
            return;
          }
          setJob({ id: r.value.jobId, kind: 'download', project: name, status: 'running', stage: 'starting', message: '准备中', percent: 0, log: [] });
          startPolling(r.value.jobId);
        },
        [call, startPolling],
      );

      /** need-input 之后带上用户补充的参数重发一次（同一项目、同一版本）。 */
      const onResolveJob = useCallback(
        async (extra) => {
          if (!job) return;
          // 上传也会因「默认加密」停在 need-input，必须按 kind 分流，
          // 否则会拿上传任务去发起一次下载。
          if (job.kind === 'upload') {
            await onUpload(job.project, extra);
            return;
          }
          const versionId = job.error?.versionId || job.versionId || null;
          await onDownload(job.project, versionId, extra);
        },
        [job, onUpload, onDownload],
      );

      const onBind = useCallback(
        async (name, localDir) => {
          const r = await call(EP.projectBind, { name, localDir });
          if (r.ok) refresh();
          return r.ok ? { ok: true, text: r.value.note || '已保存' } : { ok: false, text: r.text };
        },
        [call, refresh],
      );

      const onCreate = useCallback(
        async (name, localDir) => {
          if (!name) return { ok: false, text: '请填写项目名' };
          if (!localDir) return { ok: false, text: '请填写本地目录' };
          const r = await call(EP.projectCreate, { name, localDir });
          if (r.ok) refresh();
          return r.ok ? { ok: true, text: r.value.note || '已创建' } : { ok: false, text: r.text };
        },
        [call, refresh],
      );

      const onDelete = useCallback(
        async (name) => {
          const sure = window.confirm(
            `删除项目「${name}」会同时删除远端所有版本邮件，且不可恢复。\n\n确定删除吗？`,
          );
          if (!sure) return;
          const alsoLocal = window.confirm('是否同时移除本机的目录绑定？（点「取消」= 只删远端，保留本地绑定）');
          const r = await call(EP.projectDelete, { name, removeLocal: alsoLocal });
          if (r.ok) refresh();
          else window.alert(r.text);
        },
        [call, refresh],
      );

      const onKeepPrev = useCallback(
        async (name, keepPrev) => {
          const r = await call(EP.projectKeepPrev, { name, keepPrev });
          if (r.ok) {
            window.alert(r.value.note);
            // 开关已落库，刷新一下让卡片上的状态同步
            refresh();
          } else window.alert(r.text);
        },
        [call, refresh],
      );

      const onCleanResidue = useCallback(
        async (name) => {
          const r = await call(EP.projectCleanResidue, { name });
          if (r.ok) {
            window.alert(r.value.message);
            refresh();
          } else window.alert(r.text);
        },
        [call, refresh],
      );

      /** 日志分区用：拉取最近 N 天日志。返回 { ok, value:{logs} } 或 { ok:false, text }。 */
      const onLoadLogs = useCallback(
        async (days) => {
          const r = await call(EP.logsRead, { days });
          return r.ok ? { ok: true, value: r.value } : { ok: false, text: r.text };
        },
        [call],
      );

      const onSaveCreds = useCallback(
        async (account, token) => {
          if (!account || !token) return { ok: false, text: '邮箱地址与授权码都要填' };
          const r = await call(EP.credentialsSave, { account, token });
          if (r.ok) {
            refresh();
            return { ok: true, text: `已保存 ${r.value.accountMasked}` };
          }
          return { ok: false, text: r.text };
        },
        [call, refresh],
      );

      const onTest = useCallback(
        async (what, extra) => {
          // 百度授权成功后，父组件调这个刷新整体状态（含 token 剩余有效期）
          if (what === 'refresh') {
            await refresh();
            return { ok: true, text: '已刷新状态' };
          }
          if (what === 'backups') {
            const r = await call(EP.configBackups);
            return r.ok ? { ok: true, value: r.value } : { ok: false, text: r.text };
          }
          if (what === 'backupNow') {
            const r = await call(EP.configBackupNow);
            if (!r.ok) return { ok: false, text: r.text };
            // 「立即备份」后本机绑定表没变，但远端多了一份，顺手刷新清单时间
            refresh();
            return { ok: r.value.ok === true, text: r.value.message + (r.value.at ? `（${fmtTime(r.value.at)}）` : '') };
          }
          if (what === 'restore') {
            const r = await call(EP.configRestore, extra || {});
            if (!r.ok) return { ok: false, text: r.text };
            if (r.value?.needConfirm) {
              // 只回报差异，绝不落盘；用户确认后由界面二次调用
              return { ok: true, needConfirm: true, diff: r.value.diff, at: r.value.at };
            }
            refresh();
            return { ok: true, text: '已按备份恢复本机绑定表（原配置已另存为 .bak 文件）' };
          }
          const r = await call(EP.testConnection);
          if (r.ok) {
            return {
              ok: true,
              text: `连接正常（${r.value.elapsedMs} ms）· 数据文件夹${r.value.folder?.dataFolderExists ? '已存在' : '尚未创建'}`,
            };
          }
          return { ok: false, text: r.text };
        },
        [call, refresh],
      );

      // 远端被别的机器占着时，所有写操作按钮置灰（清单仍可浏览，不持锁）
      const remoteBusy = Boolean(lock && !lock.isMine && !lock.free);

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.header },
          h(SyncShuttleIcon),
          h('h1', { style: S.h1 }, '穿梭 · 同步中转'),
          h('span', { style: S.note }, '两台电脑不同时开机也能同步文件'),
        ),
        h(StatusBar, { status, lock, onRefresh: refresh, busy }),
        // 三个分区：项目（含上传/下载）、日志、设置
        //
        // 每个 TAB 外面套一层固定 76px 的包裹元素（S.tabWrap）。
        // 宽度由**包裹层**决定，按钮只负责填满它 —— 这样宿主给 button
        // 加的任何样式都无法改变横向尺寸，三个 TAB 在几何上必然等宽。
        h(
          'div',
          { style: S.tabs },
          ...([
            ['projects', '项目'],
            ['logs', '日志'],
            ['settings', '设置'],
          ].map(([key, label]) =>
            h(
              'div',
              { key, style: S.tabWrap },
              h(
                'button',
                {
                  type: 'button',
                  style: tab === key ? S.tabActive : S.tab,
                  onClick: () => setTab(key),
                },
                // 字重统一 500：激活态只靠边框色+背景+文字色区分
                h('span', { style: tab === key ? S.tabActiveText : S.tabText }, label),
              ),
            ),
          )),
        ),
        tab === 'projects'
          ? h(ProjectsTab, {
              list,
              status,
              onUpload,
              onDownload,
              onBind,
              onCreate,
              onDelete,
              onKeepPrev,
              onCleanResidue,
              currentJob: job && job.status === 'running' ? job : null,
              remoteBusy,
              job,
              onDismissJob: () => setJob(null),
              onResolveJob,
            })
          : null,
        tab === 'logs' ? h(LogsTab, { onLoad: onLoadLogs, status }) : null,
        tab === 'settings' ? h(SettingsTab, { settings, sources, onSave: onSaveCreds, onTest, status, call }) : null,
      );
    }

    const inject = ['slots', 'connection'];

    function apply(ctx) {
      const rpc = (endpoint, payload, signal) => ctx.connection.rpc.call(CHANNEL, endpoint, payload, signal);
      const disposers = [];

      disposers.push(
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 61, label: '穿梭 · 同步中转' },
            SyncShuttleIcon,
          ),
        ),
      );

      disposers.push(
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({ rpc }) }, SyncShuttlePage),
        ),
      );

      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.();
          } catch {
            /* ignore */
          }
        }
      };
    }

    exports.apply = apply;
    exports.inject = inject;

    return module.exports;
  },
});
