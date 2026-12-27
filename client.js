/**
 * dsh-model-queue — 浏览器半区。
 *
 * 1. 「设置 → 模型队列」页：读取 Host 当前已加载的供应商/模型，增删/排序队列，查看状态并重置。
 * 2. 把主机模型目录中的「模型队列（自动切换）」在会话模型选择器与 /model 弹层里置顶：
 *    DSH 的模型选择器会把 deepseek-account / deepseek-official 特殊排在最前，因此这里对
 *    ModelDirectory 视图做一个纯显示层包装（不修改 Host 数据与选择结果）。
 * 3. 队列全部失败时调用 ctx.conversation.blocks 禁用输入框并提示先重置。
 *
 * 数据面：POST /__dsh-model-queue/api（同源 JSON）。
 */
(function (root) {
  if (!root || !root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== 'function') return;
  root.__ModuleLoader__.load({
    id: 'dsh-model-queue',
    factory: function (require) {
      var React = require('react');
      var h = React.createElement;
      var useState = React.useState;
      var useEffect = React.useEffect;
      var useCallback = React.useCallback;
      var useRef = React.useRef;
      var useSyncExternalStore = React.useSyncExternalStore;

      var API = '/__dsh-model-queue/api';
      var PROVIDER = 'model-queue';
      var MODEL = 'queue';
      var SORT_PREFIX = 'mf-sort:';
      var SECTION_ID = 'dsh-model-queue';
      var NS = 'settings.modelQueue';
      var PLUGIN_ID = 'dsh-model-queue';

      var DICT = {
        zh: {
          nav: '模型队列',
          title: '模型队列',
          subtitle: '把当前已加载的供应商/模型排成有序队列。选中「模型队列（自动切换）」作为会话模型后，任一项在原生重试耗尽后仍调用失败（用户主动取消除外）会自动切换到下一项，继续完成当前轮；全部失败后暂停发送，需手动重置。',
          statusTitle: '运行状态',
          statusNormal: '正常',
          statusExhausted: '已全部失败 · 已暂停',
          statusEmpty: '队列为空',
          statusQueueCount: '{count} 个模型',
          exhaustedAt: '发生时间：',
          lastFailures: '失败明细',
          noFailures: '没有失败记录',
          activeSessions: '本轮生效状态',
          noSessions: '当前没有正在使用队列的会话',
          activeModel: '当前生效',
          failedModels: '本轮已失败',
          addTitle: '添加模型到队列',
          providerLabel: '供应商',
          modelLabel: '模型',
          add: '添加到队列',
          adding: '添加中…',
          noProviders: '当前没有已加载的供应商（或只有队列自身）。',
          noModels: '该供应商没有可用模型。',
          refresh: '刷新供应商与模型',
          queueTitle: '队列顺序',
          queueHint: '按从上到下的顺序尝试；同一轮内已失败的项不会重复尝试。修改队列会清除进行中的轮次状态。',
          emptyQueue: '队列为空。请先在下方选择供应商和模型并添加到队列。',
          up: '上移',
          down: '下移',
          remove: '删除',
          unavailable: '当前未加载',
          alreadyInQueue: '已在队列',
          reset: '重置队列状态',
          resetting: '重置中…',
          resetHint: '全部失败后必须点击重置才能恢复发送；修改队列后若仍处于耗尽状态，也需要重置。',
          resetDone: '队列状态已重置。',
          configPath: '配置文件：',
          statePath: '状态文件：',
          loadFailed: '读取配置失败：',
          errorPrefix: '出错了：',
          loading: '加载中…',
          composerBlocked: '模型队列已全部失败，请到「设置 → 模型队列」点击「重置队列状态」后再发送',
          providerAccount: 'DeepSeek 账号',
          providerOfficial: 'DeepSeek 官方',
          syncItem: '同步中',
          dismiss: '关闭提示',
        },
        en: {
          nav: 'Model queue',
          title: 'Model queue',
          subtitle: 'Arrange the currently loaded providers/models into an ordered queue. When “Model queue (auto)” is selected as the session model, a model that still fails after its native retries (except user cancellation) hands this turn to the next entry; when every model fails, new messages are paused until you reset the queue state.',
          statusTitle: 'Status',
          statusNormal: 'Healthy',
          statusExhausted: 'All models failed · paused',
          statusEmpty: 'Queue is empty',
          statusQueueCount: '{count} model(s)',
          exhaustedAt: 'Failed at: ',
          lastFailures: 'Failure details',
          noFailures: 'No failures recorded',
          activeSessions: 'Turn state',
          noSessions: 'No session is currently using the queue',
          activeModel: 'Active',
          failedModels: 'Failed this turn',
          addTitle: 'Add a model to the queue',
          providerLabel: 'Provider',
          modelLabel: 'Model',
          add: 'Add to queue',
          adding: 'Adding…',
          noProviders: 'No loaded providers (or only the queue itself).',
          noModels: 'This provider has no available models.',
          refresh: 'Refresh providers and models',
          queueTitle: 'Queue order',
          queueHint: 'Tried from top to bottom. A model that failed this turn is not retried until a new turn. Editing the queue resets in-flight turn state.',
          emptyQueue: 'The queue is empty. Pick a provider and model below and add it.',
          up: 'Move up',
          down: 'Move down',
          remove: 'Remove',
          unavailable: 'Not loaded now',
          alreadyInQueue: 'In queue',
          reset: 'Reset queue state',
          resetting: 'Resetting…',
          resetHint: 'After all models fail, reset is required before messages are accepted again. If the queue is still exhausted after edits, reset it too.',
          resetDone: 'Queue state reset.',
          configPath: 'Config file: ',
          statePath: 'State file: ',
          loadFailed: 'Failed to read configuration: ',
          errorPrefix: 'Error: ',
          loading: 'Loading…',
          composerBlocked: 'All models in the model queue failed. Open Settings → Model queue and click “Reset queue state” before sending another message.',
          providerAccount: 'DeepSeek account',
          providerOfficial: 'DeepSeek official',
          syncItem: 'Syncing',
          dismiss: 'Dismiss notice',
        },
      };

      var CSS = [
        '.mf-root{display:flex;flex-direction:column;gap:14px;max-width:820px;color:var(--dsw-alias-label-primary);}',
        '.mf-title{margin:0;font-size:18px;line-height:26px;font-weight:600;}',
        '.mf-sub{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);}',
        '.mf-card{display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));}',
        '.mf-card-warn{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-1);}',
        '.mf-row{display:flex;align-items:center;gap:8px;}',
        '.mf-row-wrap{flex-wrap:wrap;align-items:flex-end;}',
        '.mf-grow{flex:1;min-width:0;}',
        '.mf-heading{margin:0;font-size:14px;line-height:20px;font-weight:600;}',
        '.mf-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
        '.mf-label{display:block;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);margin-bottom:4px;}',
        '.mf-field{display:flex;flex-direction:column;min-width:180px;flex:1;}',
        '.mf-select{box-sizing:border-box;height:30px;padding:0 26px 0 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background-color:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;appearance:none;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 15px) 12px,calc(100% - 10px) 12px;background-size:5px 5px,5px 5px;background-repeat:no-repeat;width:100%;}',
        '.mf-select:hover:not(:disabled){border-color:var(--dsw-alias-border-l4,var(--dsw-alias-border-l3));}',
        '.mf-select:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));}',
        '.mf-select:disabled{opacity:.5;cursor:default;}',
        '.mf-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:30px;padding:0 12px;border-radius:8px;font:inherit;font-size:12px;line-height:18px;cursor:pointer;flex:none;}',
        '.mf-btn-primary{border:none;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground,#fff);}',
        '.mf-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary));}',
        '.mf-btn-secondary{border:1px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-primary);}',
        '.mf-btn-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid);}',
        '.mf-btn-danger{border:none;background:transparent;color:var(--dsw-alias-state-error-primary);}',
        '.mf-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,transparent);}',
        '.mf-btn:disabled{opacity:.4;cursor:default;}',
        '.mf-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));}',
        '.mf-icon-btn{width:28px;height:28px;padding:0;font-size:13px;line-height:1;}',
        '.mf-badge{display:inline-flex;align-items:center;border-radius:999px;padding:1px 9px;font-size:11px;line-height:18px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);flex:none;}',
        '.mf-badge-ok{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-primary));border-color:var(--dsw-alias-state-success-primary,var(--dsw-alias-border-l1));}',
        '.mf-badge-error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);}',
        '.mf-badge-info{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);}',
        '.mf-divider{height:1px;background:var(--dsw-alias-border-l1);}',
        '.mf-list{display:flex;flex-direction:column;gap:6px;}',
        '.mf-item{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);}',
        '.mf-index{flex:none;min-width:20px;height:20px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:16px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}',
        '.mf-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;}',
        '.mf-item-name{font-size:13px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.mf-item-route{font-family:var(--ds-font-family-code,var(--dsw-alias-font-family-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace));font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.mf-empty{padding:16px;text-align:center;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;}',
        '.mf-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);}',
        '.mf-notice{font-size:12px;line-height:18px;color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-secondary));}',
        '.mf-mono{font-family:var(--dsw-alias-font-family-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;line-height:16px;}',
        '.mf-session{padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:18px;}',
        '.mf-session-title{font-family:var(--dsw-alias-font-family-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;color:var(--dsw-alias-label-secondary);}',
        '.mf-meta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));word-break:break-all;}',
        '.mf-footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
        '.mf-banner{display:flex;align-items:flex-start;gap:10px;width:100%;box-sizing:border-box;margin:0 0 8px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;}',
        '.mf-banner-error{border-color:var(--dsw-alias-state-error-primary);}',
        '.mf-banner-info{border-color:var(--dsw-alias-state-business-primary);}',
        '.mf-banner-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}',
        '.mf-banner-title{font-weight:600;}',
        '.mf-banner-detail{color:var(--dsw-alias-label-secondary);word-break:break-word;}',
        '.mf-banner-close{flex:none;width:24px;height:24px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:16px;line-height:1;cursor:pointer;}',
        '.mf-banner-close:hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-primary);}',
        '.mf-banner-close:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));}',
      ].join('\n');

      function format(t, key, values) {
        var text = t(key);
        for (var name in values) {
          if (Object.prototype.hasOwnProperty.call(values, name)) {
            text = text.split('{' + name + '}').join(String(values[name]));
          }
        }
        return text;
      }

      function callApi(body) {
        return fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
        }).then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (!res.ok || (data && data.error)) {
              throw new Error((data && data.error) || ('HTTP ' + res.status));
            }
            return data;
          });
        });
      }

      function routeText(entry) {
        return entry ? (entry.provider + '/' + entry.model) : '';
      }

      function formatTime(value) {
        if (typeof value !== 'string' || value === '') return '';
        var date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return date.toLocaleString();
      }

      // ── 设置页 ──────────────────────────────────────────────────────────────
      function StatusCard(props) {
        var t = props.t;
        var data = props.data;
        var status = data.status || {};
        var exhausted = status.exhausted || null;
        var queueLength = Array.isArray(data.queue) ? data.queue.length : 0;
        var badgeClass = 'mf-badge';
        var badgeText = t('statusNormal');
        if (exhausted !== null) {
          badgeClass = 'mf-badge mf-badge-error';
          badgeText = t('statusExhausted');
        } else if (queueLength === 0) {
          badgeClass = 'mf-badge mf-badge-info';
          badgeText = t('statusEmpty');
        } else {
          badgeClass = 'mf-badge mf-badge-ok';
        }
        var failures = exhausted && Array.isArray(exhausted.failures) ? exhausted.failures : [];
        var sessions = Array.isArray(status.sessions) ? status.sessions : [];
        return h('div', { className: 'mf-card' + (exhausted !== null ? ' mf-card-warn' : '') },
          h('div', { className: 'mf-row mf-row-wrap' },
            h('h3', { className: 'mf-heading mf-grow' }, t('statusTitle')),
            h('span', { className: badgeClass }, badgeText),
            h('span', { className: 'mf-badge' }, format(t, 'statusQueueCount', { count: queueLength }))
          ),
          exhausted !== null
            ? h('div', { className: 'mf-row mf-row-wrap', role: 'status' },
              h('span', { className: 'mf-error' }, exhausted.message || ''),
              exhausted.at ? h('span', { className: 'mf-meta' }, t('exhaustedAt') + formatTime(exhausted.at)) : null
            )
            : null,
          exhausted !== null && failures.length > 0
            ? h('div', { className: 'mf-list' },
              h('div', { className: 'mf-label' }, t('lastFailures')),
              failures.map(function (item, index) {
                return h('div', { key: index, className: 'mf-session' },
                  h('span', { className: 'mf-item-route' }, item.provider + '/' + item.model),
                  h('span', { className: 'mf-error' }, [item.code, item.status ? ' · HTTP ' + item.status : '', item.message ? '：' + item.message : ''].join(''))
                );
              })
            )
            : null,
          sessions.length > 0
            ? h('div', { className: 'mf-list' },
              h('div', { className: 'mf-label' }, t('activeSessions')),
              sessions.map(function (item) {
                var failed = Array.isArray(item.failed) ? item.failed : [];
                return h('div', { key: item.sessionId, className: 'mf-session' },
                  h('span', { className: 'mf-session-title' }, item.sessionId),
                  item.active !== null
                    ? h('span', { className: 'mf-hint' }, t('activeModel') + '：' + routeText(item.active))
                    : null,
                  failed.length > 0
                    ? h('span', { className: 'mf-hint' }, t('failedModels') + '：' + failed.map(function (entry) {
                      return routeText(entry) + (entry.code ? '（' + entry.code + '）' : '');
                    }).join('、'))
                    : null
                );
              })
            )
            : null,
          exhausted === null && sessions.length === 0
            ? h('p', { className: 'mf-hint' }, t('noSessions'))
            : null
        );
      }

      function AddCard(props) {
        var t = props.t;
        var data = props.data;
        var busy = props.busy;
        var selectedProvider = props.selectedProvider;
        var selectedModel = props.selectedModel;
        var onProvider = props.onProvider;
        var onModel = props.onModel;
        var onAdd = props.onAdd;
        var onRefresh = props.onRefresh;
        var catalog = Array.isArray(data.catalog) ? data.catalog : [];
        var providerOptions = catalog.filter(function (group) { return group.models.length > 0; });
        var currentGroup = catalog.find(function (group) { return group.id === selectedProvider; }) || null;
        var modelOptions = currentGroup ? currentGroup.models : [];
        var duplicate = Array.isArray(data.queue) && data.queue.some(function (entry) {
          return entry.provider === selectedProvider && entry.model === selectedModel;
        });
        var canAdd = !busy && selectedProvider !== null && selectedModel !== null && !duplicate && modelOptions.length > 0;

        return h('div', { className: 'mf-card' },
          h('div', { className: 'mf-row mf-row-wrap' },
            h('h3', { className: 'mf-heading mf-grow' }, t('addTitle')),
            h('button', {
              type: 'button',
              className: 'mf-btn mf-btn-secondary',
              disabled: busy,
              onClick: onRefresh,
            }, t('refresh'))
          ),
          providerOptions.length === 0
            ? h('div', { className: 'mf-empty' }, t('noProviders'))
            : h('div', { className: 'mf-row mf-row-wrap' },
              h('div', { className: 'mf-field' },
                h('label', { className: 'mf-label', htmlFor: 'mf-provider-select' }, t('providerLabel')),
                h('select', {
                  id: 'mf-provider-select',
                  className: 'mf-select',
                  value: selectedProvider === null ? '' : selectedProvider,
                  disabled: busy,
                  onChange: function (event) { onProvider(event.target.value); },
                }, providerOptions.map(function (group) {
                  return h('option', { key: group.id, value: group.id }, group.name + ' · ' + group.id);
                }))
              ),
              h('div', { className: 'mf-field' },
                h('label', { className: 'mf-label', htmlFor: 'mf-model-select' }, t('modelLabel')),
                h('select', {
                  id: 'mf-model-select',
                  className: 'mf-select',
                  value: selectedModel === null ? '' : selectedModel,
                  disabled: busy || modelOptions.length === 0,
                  onChange: function (event) { onModel(event.target.value); },
                }, modelOptions.length === 0
                  ? [h('option', { key: '__none', value: '' }, t('noModels'))]
                  : modelOptions.map(function (model) {
                    var inQueue = Array.isArray(data.queue) && data.queue.some(function (entry) {
                      return entry.provider === selectedProvider && entry.model === model.id;
                    });
                    return h('option', { key: model.id, value: model.id }, model.name + (inQueue ? '（' + t('alreadyInQueue') + '）' : ''));
                  }))
              ),
              h('button', {
                type: 'button',
                className: 'mf-btn mf-btn-primary',
                disabled: !canAdd,
                onClick: onAdd,
              }, busy ? t('adding') : t('add'))
            ),
          duplicate ? h('p', { className: 'mf-hint' }, t('alreadyInQueue')) : null
        );
      }

      function QueueCard(props) {
        var t = props.t;
        var data = props.data;
        var busy = props.busy;
        var onMove = props.onMove;
        var onRemove = props.onRemove;
        var queue = Array.isArray(data.queue) ? data.queue : [];
        return h('div', { className: 'mf-card' },
          h('h3', { className: 'mf-heading' }, t('queueTitle')),
          h('p', { className: 'mf-hint' }, t('queueHint')),
          queue.length === 0
            ? h('div', { className: 'mf-empty' }, t('emptyQueue'))
            : h('div', { className: 'mf-list' }, queue.map(function (entry, index) {
              var label = (entry.providerName || entry.provider) + ' · ' + (entry.modelName || entry.model);
              return h('div', { key: entry.provider + '/' + entry.model, className: 'mf-item' },
                h('span', { className: 'mf-index' }, String(index + 1)),
                h('div', { className: 'mf-item-main' },
                  h('span', { className: 'mf-item-name', title: label }, label),
                  h('span', { className: 'mf-item-route' }, entry.provider + '/' + entry.model)
                ),
                entry.available === false ? h('span', { className: 'mf-badge mf-badge-error' }, t('unavailable')) : null,
                h('button', {
                  type: 'button',
                  className: 'mf-btn mf-btn-secondary mf-icon-btn',
                  disabled: busy || index === 0,
                  'aria-label': t('up'),
                  title: t('up'),
                  onClick: function () { onMove(index, index - 1); },
                }, '↑'),
                h('button', {
                  type: 'button',
                  className: 'mf-btn mf-btn-secondary mf-icon-btn',
                  disabled: busy || index === queue.length - 1,
                  'aria-label': t('down'),
                  title: t('down'),
                  onClick: function () { onMove(index, index + 1); },
                }, '↓'),
                h('button', {
                  type: 'button',
                  className: 'mf-btn mf-btn-danger mf-icon-btn',
                  disabled: busy,
                  'aria-label': t('remove'),
                  title: t('remove'),
                  onClick: function () { onRemove(index); },
                }, '×')
              );
            }))
        );
      }

      function ResetCard(props) {
        var t = props.t;
        var busy = props.busy;
        var onReset = props.onReset;
        var notice = props.notice;
        return h('div', { className: 'mf-card' },
          h('div', { className: 'mf-row mf-row-wrap' },
            h('p', { className: 'mf-hint mf-grow' }, t('resetHint')),
            h('button', {
              type: 'button',
              className: 'mf-btn mf-btn-secondary',
              disabled: busy,
              onClick: onReset,
            }, busy ? t('resetting') : t('reset'))
          ),
          notice ? h('div', { className: 'mf-notice', role: 'status' }, notice) : null
        );
      }

      function ModelQueuePage(props) {
        var t = props.t;
        var aliveRef = useRef(true);
        var [data, setData] = useState(null);
        var [error, setError] = useState(null);
        var [busy, setBusy] = useState(false);
        var [selectedProvider, setSelectedProvider] = useState(null);
        var [selectedModel, setSelectedModel] = useState(null);
        var [notice, setNotice] = useState(null);

        var refresh = useCallback(function () {
          return callApi({ action: 'state' }).then(function (value) {
            if (!aliveRef.current) return;
            setData(value);
            setError(null);
          }).catch(function (failure) {
            if (aliveRef.current) setError(String(failure && failure.message ? failure.message : failure));
          });
        }, []);

        useEffect(function () {
          aliveRef.current = true;
          refresh();
          var timer = setInterval(function () {
            callApi({ action: 'status' }).then(function (value) {
              if (!aliveRef.current || !value || value.status === undefined) return;
              setData(function (previous) {
                if (previous === null) return previous;
                return Object.assign({}, previous, { status: value.status });
              });
            }).catch(function () { /* keep last snapshot */ });
          }, 2000);
          return function () {
            aliveRef.current = false;
            clearInterval(timer);
          };
        }, [refresh]);

        useEffect(function () {
          if (data === null) return;
          var catalog = Array.isArray(data.catalog) ? data.catalog : [];
          var provider = selectedProvider;
          var group = provider === null ? null : catalog.find(function (item) { return item.id === provider; });
          if (group === undefined || group === null) {
            var first = catalog.find(function (item) { return item.models.length > 0; }) || catalog[0] || null;
            provider = first ? first.id : null;
            group = first;
            setSelectedProvider(provider);
          }
          if (!group || !Array.isArray(group.models) || group.models.length === 0) {
            if (selectedModel !== null) setSelectedModel(null);
            return;
          }
          if (!group.models.some(function (model) { return model.id === selectedModel; })) {
            setSelectedModel(group.models[0].id);
          }
        }, [data, selectedProvider, selectedModel]);

        var run = useCallback(function (body, successNotice) {
          setBusy(true);
          setNotice(null);
          return callApi(body).then(function (value) {
            if (!aliveRef.current) return;
            setData(value);
            setError(null);
            if (successNotice) setNotice(successNotice);
          }).catch(function (failure) {
            if (aliveRef.current) setError(String(failure && failure.message ? failure.message : failure));
          }).then(function () {
            if (aliveRef.current) setBusy(false);
          });
        }, []);

        var onAdd = useCallback(function () {
          if (selectedProvider === null || selectedModel === null) return;
          run({ action: 'add', provider: selectedProvider, model: selectedModel });
        }, [run, selectedProvider, selectedModel]);
        var onRemove = useCallback(function (index) {
          run({ action: 'remove', index: index });
        }, [run]);
        var onMove = useCallback(function (from, to) {
          run({ action: 'move', from: from, to: to });
        }, [run]);
        var onReset = useCallback(function () {
          run({ action: 'reset' }, t('resetDone'));
        }, [run, t]);
        var onRefresh = useCallback(function () {
          refresh();
        }, [refresh]);

        if (data === null) {
          return h('div', { className: 'mf-root' },
            h('div', null,
              h('h2', { className: 'mf-title' }, t('title')),
              h('p', { className: 'mf-sub' }, t('subtitle'))
            ),
            error === null ? h('div', { className: 'mf-empty' }, t('loading')) : h('div', { className: 'mf-error', role: 'alert' }, t('errorPrefix') + error)
          );
        }

        return h('div', { className: 'mf-root' },
          h('div', null,
            h('h2', { className: 'mf-title' }, t('title')),
            h('p', { className: 'mf-sub' }, t('subtitle'))
          ),
          error === null ? null : h('div', { className: 'mf-error', role: 'alert' }, t('errorPrefix') + error),
          data.configError ? h('div', { className: 'mf-error', role: 'alert' }, t('loadFailed') + data.configError) : null,
          h(StatusCard, { t: t, data: data }),
          h(AddCard, {
            t: t,
            data: data,
            busy: busy,
            selectedProvider: selectedProvider,
            selectedModel: selectedModel,
            onProvider: function (value) {
              setSelectedProvider(value);
              setSelectedModel(null);
              setError(null);
            },
            onModel: function (value) {
              setSelectedModel(value);
              setError(null);
            },
            onAdd: onAdd,
            onRefresh: onRefresh,
          }),
          h(QueueCard, { t: t, data: data, busy: busy, onMove: onMove, onRemove: onRemove }),
          h(ResetCard, { t: t, busy: busy, onReset: onReset, notice: notice }),
          data.configPath ? h('div', { className: 'mf-meta' }, t('configPath') + data.configPath) : null,
          data.statePath ? h('div', { className: 'mf-meta' }, t('statePath') + data.statePath) : null
        );
      }

      // ── 会话内醒目提示条：由状态轮询驱动，显示最近一次切换/暂停原因 ───────────
      function NoticeDock(props) {
        var t = props.t;
        var snapshot = useSyncExternalStore(props.statusSource.subscribe, props.statusSource.getSnapshot);
        var dismissedState = useState(null);
        var dismissed = dismissedState[0];
        var setDismissed = dismissedState[1];
        var status = snapshot && snapshot.status ? snapshot.status : null;
        var list = status && Array.isArray(status.notices) ? status.notices : [];
        var latest = null;
        for (var index = list.length - 1; index >= 0; index -= 1) {
          if (list[index] && list[index].sessionId === props.sessionId) {
            latest = list[index];
            break;
          }
        }
        if (latest === null || dismissed === latest.id) return null;
        var isError = latest.kind === 'all-failed' || latest.kind === 'blocked' || latest.kind === 'empty';
        return h('div', {
          className: 'mf-banner ' + (isError ? 'mf-banner-error' : 'mf-banner-info'),
          role: 'status',
          'data-plugin': PLUGIN_ID,
          'data-kind': latest.kind || 'info',
        },
          h('div', { className: 'mf-banner-main' },
            h('div', { className: 'mf-banner-title' }, latest.summary || ''),
            latest.detail ? h('div', { className: 'mf-banner-detail' }, latest.detail) : null
          ),
          h('button', {
            type: 'button',
            className: 'mf-banner-close',
            'aria-label': t('dismiss'),
            title: t('dismiss'),
            onClick: function () { setDismissed(latest.id); },
          }, '×')
        );
      }

      // ── 模型选择器置顶视图 & 耗尽后禁用输入框 ─────────────────────────────────
      function apply(ctx) {
        var t = ctx.locale.bind(NS);
        var tracked = new Map();
        var blockedSessions = new Set();
        var blocks = null;
        var currentStatus = null;
        var alive = true;
        var statusSnapshot = { status: null };
        var lastStatusJson = '';
        var statusListeners = new Set();
        var statusSource = {
          subscribe: function (listener) {
            statusListeners.add(listener);
            return function () { statusListeners.delete(listener); };
          },
          getSnapshot: function () { return statusSnapshot; },
        };

        function setStatus(status) {
          var json = JSON.stringify(status);
          if (json === lastStatusJson) return;
          lastStatusJson = json;
          statusSnapshot = { status: status };
          statusListeners.forEach(function (listener) { listener(); });
        }

        function isQueueSelection(selection) {
          return selection !== null && selection !== undefined
            && selection.provider === PROVIDER && selection.model === MODEL;
        }

        function updateBlocks() {
          if (blocks === null) return;
          var exhausted = currentStatus !== null && currentStatus.exhausted !== null && currentStatus.exhausted !== undefined;
          tracked.forEach(function (view, sessionId) {
            var snapshot = view.store.getSnapshot();
            var shouldBlock = isQueueSelection(snapshot.current) && exhausted;
            if (shouldBlock) {
              blocks.set(sessionId, { reason: t('composerBlocked') });
              blockedSessions.add(sessionId);
            } else if (blockedSessions.has(sessionId)) {
              try {
                var existing = blocks.storeFor(sessionId).getSnapshot();
                if (existing === undefined || existing.reason === t('composerBlocked')) {
                  blocks.set(sessionId, undefined);
                }
              } catch (failure) {
                blocks.set(sessionId, undefined);
              }
              blockedSessions.delete(sessionId);
            }
          });
        }

        function maybeUpdateBlocks() {
          if (blocks === null) return;
          if ((currentStatus !== null && currentStatus.exhausted !== null && currentStatus.exhausted !== undefined)
            || blockedSessions.size > 0) {
            updateBlocks();
          }
        }

        function viewProvider(provider) {
          return provider === 'deepseek-account' || provider === 'deepseek-official'
            ? SORT_PREFIX + provider
            : provider;
        }

        function realProvider(provider) {
          return typeof provider === 'string' && provider.indexOf(SORT_PREFIX) === 0
            ? provider.slice(SORT_PREFIX.length)
            : provider;
        }

        function mapSelection(selection) {
          if (selection === null || selection === undefined) return selection;
          var provider = viewProvider(selection.provider);
          if (provider === selection.provider) return selection;
          return Object.assign({}, selection, { provider: provider });
        }

        var lastGroupsSource = null;
        var lastGroupsView = null;

        // 只有目录分组本身变化时才重建视图分组；选择状态（selecting/pending/current）变化时复用同一 groups 引用，
        // 避免模型选择器在每次 select 引起的 store 更新中重复构建分组/搜索索引。
        function viewGroupsOf(sourceGroups) {
          if (sourceGroups === lastGroupsSource) return lastGroupsView;
          var queueGroup = null;
          var rest = [];
          for (var index = 0; index < sourceGroups.length; index += 1) {
            var group = sourceGroups[index];
            if (group && group.id === PROVIDER) queueGroup = group;
            else if (group) rest.push(group);
          }
          lastGroupsSource = sourceGroups;
          if (queueGroup === null) {
            lastGroupsView = sourceGroups;
            return lastGroupsView;
          }
          lastGroupsView = [queueGroup].concat(rest.map(function (group) {
            var mappedId = viewProvider(group.id);
            if (mappedId === group.id) return group;
            var name = group.id === 'deepseek-account' ? t('providerAccount') : group.name;
            return Object.assign({}, group, { id: mappedId, name: name });
          }));
          return lastGroupsView;
        }

        function transformSnapshot(snapshot) {
          if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.groups)) return snapshot;
          var groups = viewGroupsOf(snapshot.groups);
          var current = mapSelection(snapshot.current);
          var pending = mapSelection(snapshot.pending);
          if (groups === snapshot.groups && current === snapshot.current && pending === snapshot.pending) return snapshot;
          return Object.assign({}, snapshot, {
            groups: groups,
            current: current,
            pending: pending,
          });
        }

        function translateSelection(selection) {
          if (selection === null || selection === undefined) return selection;
          var provider = realProvider(selection.provider);
          if (provider === selection.provider) return selection;
          return Object.assign({}, selection, { provider: provider });
        }

        function createView(sessionId, real) {
          var realStore = real.store;
          var lastRealSnapshot = null;
          var lastViewSnapshot = null;
          var viewStore = {
            getSnapshot: function () {
              var snapshot = realStore.getSnapshot();
              if (snapshot === lastRealSnapshot && lastViewSnapshot !== null) return lastViewSnapshot;
              lastRealSnapshot = snapshot;
              lastViewSnapshot = transformSnapshot(snapshot);
              return lastViewSnapshot;
            },
            subscribe: function (listener) {
              return realStore.subscribe(function () {
                maybeUpdateBlocks();
                if (typeof listener === 'function') listener();
              });
            },
          };

          var view = new Proxy(real, {
            get: function (target, property) {
              if (property === 'store') return viewStore;
              if (property === 'select') {
                return function (selection) { return target.select(translateSelection(selection)); };
              }
              if (property === 'load') {
                return function () {
                  return target.load().then(function () { return viewStore.getSnapshot(); });
                };
              }
              var value = target[property];
              if (typeof value === 'function') return value.bind(target);
              return value;
            },
          });
          tracked.set(String(sessionId), view);
          maybeUpdateBlocks();
          return view;
        }

        ctx.effect(function () {
          return ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en });
        }, 'dsh-model-queue: locale dictionaries');

        ctx.effect(function () {
          var style = document.createElement('style');
          style.setAttribute('data-plugin', PLUGIN_ID);
          style.textContent = CSS;
          document.head.appendChild(style);
          return function () { style.remove(); };
        }, 'dsh-model-queue: styles');

        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 72,
            label: function () { return t('nav'); },
            locale: NS,
          }, ModelQueuePage);
        });

        ctx.slots.inject('conversation.input.dock', function () {
          return ctx.slots.register({
            name: 'conversation.input.dock',
            id: 'model-queue-notice',
            order: 10,
            locale: NS,
            inject: function (sessionId) {
              return { sessionId: sessionId, statusSource: statusSource };
            },
          }, NoticeDock);
        });

        // 定时读取轻量状态：供模型选择器禁用/恢复输入框使用；设置页自己还会按需刷新完整状态。
        ctx.effect(function () {
          var disposed = false;
          var inFlight = false;
          var poll = function () {
            if (disposed || inFlight) return;
            inFlight = true;
            callApi({ action: 'status' }).then(function (value) {
              if (disposed || !value || value.status === undefined) return;
              currentStatus = value.status;
              setStatus(value.status);
              maybeUpdateBlocks();
            }).catch(function () { /* keep previous status */ }).then(function () {
              inFlight = false;
            });
          };
          poll();
          var timer = setInterval(poll, 1500);
          return function () {
            disposed = true;
            clearInterval(timer);
          };
        }, 'dsh-model-queue: status poll');

        ctx.inject(['modelDirectories'], function (scope) {
          var service = scope.modelDirectories;
          if (!service || typeof service.directoryFor !== 'function') return;
          var original = service.directoryFor;
          var wrapped = function directoryFor(sessionId) {
            var real = original.call(service, sessionId);
            if (!real || !real.store) return real;
            var existing = tracked.get(String(sessionId));
            if (existing && existing.__mfReal === real) return existing;
            var view = createView(sessionId, real);
            try {
              Object.defineProperty(view, '__mfReal', { value: real, configurable: true });
            } catch (failure) { /* ignore */ }
            return view;
          };
          scope.effect(function () {
            var hadOwn = Object.prototype.hasOwnProperty.call(service, 'directoryFor');
            var own = hadOwn ? service.directoryFor : undefined;
            try {
              service.directoryFor = wrapped;
            } catch (failure) {
              return;
            }
            return function () {
              if (service.directoryFor !== wrapped) return;
              try {
                if (hadOwn) service.directoryFor = own;
                else delete service.directoryFor;
              } catch (failure) { /* ignore */ }
              tracked.clear();
              blockedSessions.clear();
            };
          }, 'dsh-model-queue: model picker order');
        });

        ctx.inject(['conversation'], function (scope) {
          if (!scope.conversation || !scope.conversation.blocks) return;
          blocks = scope.conversation.blocks;
          maybeUpdateBlocks();
          scope.effect(function () {
            return function () {
              var ourReason = t('composerBlocked');
              blockedSessions.forEach(function (sessionId) {
                try {
                  var existing = blocks.storeFor(sessionId).getSnapshot();
                  if (existing === undefined || existing.reason === ourReason) blocks.set(sessionId, undefined);
                } catch (failure) { /* ignore */ }
              });
              blockedSessions.clear();
            };
          }, 'dsh-model-queue: clear composer blocks');
        });

        ctx.effect(function () {
          return function () {
            alive = false;
            tracked.clear();
          };
        }, 'dsh-model-queue: client teardown');
      }

      return {
        name: PLUGIN_ID,
        inject: ['slots', 'locale'],
        apply: apply,
      };
    },
  });
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null);
