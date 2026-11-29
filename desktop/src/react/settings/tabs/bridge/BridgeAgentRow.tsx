/**
 * BridgeTab 的 agent 选择器 / 展示条——水平平铺的圆形头像+名字列表。
 * 视觉对齐 AgentCardStack（无弧形堆叠 / 拖拽 / + 新建助手按钮）。
 */
import React, { useEffect, useRef } from 'react';
import { useSettingsStore } from '../../store';
import { hanaUrl, yuanFallbackAvatar } from '../../api';

interface BridgeAgentRowProps {
  value: string | null;
  onChange: (agentId: string) => void;
  readOnly?: boolean;
  onlySelected?: boolean;
  compact?: boolean;
}

export function BridgeAgentRow({
  value,
  onChange,
  readOnly = false,
  onlySelected = false,
  compact = false,
}: BridgeAgentRowProps) {
  const agents = useSettingsStore((s) => s.agents);
  const tsRef = useRef(Date.now());
  const ts = tsRef.current;

  const visibleAgents = onlySelected && value
    ? (() => {
        const matched = agents.find((a) => a.id === value);
        return matched
          ? [matched]
          : [{ id: value, name: value, yuan: 'hanako', hasAvatar: false, isPrimary: false }];
      })()
    : agents;

  // 选中项滚动进视野（仅在超宽、可滚动时）
  const scrollerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!value || onlySelected) return;
    const el = scrollerRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    const item = el.querySelector(`[data-agent-id="${value}"]`) as HTMLElement | null;
    if (!item) return;
    const containerRect = el.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const visLeft = itemRect.left - containerRect.left + el.scrollLeft;
    const visRight = visLeft + itemRect.width;
    if (visLeft < el.scrollLeft || visRight > el.scrollLeft + el.clientWidth) {
      el.scrollLeft = visLeft - (el.clientWidth - itemRect.width) / 2;
    }
  }, [onlySelected, value]);

  return (
    <div
      className={`bridge-agent-row-scroller${compact ? ' compact' : ''}`}
      ref={scrollerRef}
    >
      <div className="bridge-agent-row-list">
        {visibleAgents.map((agent) => {
          const isSelected = agent.id === value;
          return (
            <button
              key={agent.id}
              type="button"
              disabled={readOnly}
              aria-label={agent.name}
              aria-pressed={isSelected}
              data-agent-id={agent.id}
              className={`bridge-agent-row-item${isSelected ? ' selected' : ''}${readOnly ? ' read-only' : ''}`}
              onClick={() => {
                if (!readOnly) onChange(agent.id);
              }}
            >
              <div className="bridge-agent-row-card">
                <div className="bridge-agent-row-avatar-wrap">
                  <img
                    className="bridge-agent-row-avatar"
                    draggable={false}
                    src={agent.hasAvatar
                      ? hanaUrl(`/api/agents/${agent.id}/avatar?t=${ts}`)
                      : yuanFallbackAvatar(agent.yuan || 'hanako')}
                    onError={(e) => {
                      const img = e.target as HTMLImageElement;
                      img.onerror = null;
                      img.src = yuanFallbackAvatar(agent.yuan || 'hanako');
                    }}
                  />
                </div>
                {agent.isPrimary && <div className="bridge-agent-row-badge" />}
              </div>
              <span className="bridge-agent-row-name">{agent.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
