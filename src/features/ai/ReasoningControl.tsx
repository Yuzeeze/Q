import { useState } from 'react';
import { reasoningEfforts, type AiModel, type Provider, type ReasoningEffort } from '../../../shared/ai.ts';
import { loadReasoningChoices, saveReasoningChoice, type ReasoningChoiceMap } from './modelPreferences.ts';

const labels: Record<ReasoningEffort, string> = {
  none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
};

export function useReasoning(provider: Provider, model: string, models: AiModel[]) {
  const [choices, setChoices] = useState<ReasoningChoiceMap>(() => loadReasoningChoices());
  const selected = provider === 'chatgpt' && models.find(item => item.slug === model);
  const advertised = selected ? selected.reasoningEfforts : undefined;
  const levels = selected ? reasoningEfforts.filter(level => !advertised || advertised.includes(level)) : [];
  const effort = levels.find(level => level === choices[model]);
  return {
    effort, levels, known: advertised !== undefined,
    label: effort ? labels[effort] : '模型默认',
    choose: (value: string) => setChoices(previous => saveReasoningChoice(model, value, previous)),
  };
}

export function ReasoningControl({ settings, disabled }: {
  settings: ReturnType<typeof useReasoning>;
  disabled?: boolean;
}) {
  const { effort, levels, known, choose } = settings;
  return (
    <div className="studio-pop-field">
      <label style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        推理档位
        <select aria-label="推理档位" style={{ flex: 1, minWidth: 0 }} value={effort ?? ''}
          disabled={disabled || !levels.length} onChange={event => choose(event.target.value)}>
          <option value="">模型默认</option>
          {levels.map(level => <option key={level} value={level}>{labels[level]} · {level}</option>)}
        </select>
      </label>
      <small>{!levels.length ? '该模型未提供可选档位。' : known
        ? '从下一条消息生效。' : '模型未声明支持范围。可尝试手选，若被拒绝请恢复默认。'}</small>
    </div>
  );
}
