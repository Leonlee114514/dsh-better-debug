/**
 * 可选的会话级对照分桶与探索性离线报告，不是因果证据的生产器。
 *
 * 分配单位是会话，不是单条注入：同一会话一旦抽到 shadow，此后整个会话都不投递；
 * 抽到 treatment 则照常走原来的闸门。这样对照侧是「关掉提醒策略」，不是「某一步
 * 恰好没提醒、下一步又恢复」，避免同一会话内互相污染。
 * 默认 salt 公开，哈希分桶是确定性的、可预测的，不是隐藏随机分配；日志也未完整记录
 * 提醒是否送达/采纳，删失可能受分组影响，会话可能互相干扰。下面的「结局」仅是预先
 * 约定的行为比较指标，不能当作提醒有效、调试改善或因果关系的证明。
 *
 * 随机化只在原本就要投递的那一刻发生。未触发过任何信号的会话永远不会进入试验，
 * 因此这里估计的是「已经走到候选点的会话，给不给提醒」的效应，不是对所有任务的效果。
 * 分配由 SHA-256(salt + NUL + sessionId) 决定；默认固定 salt 只用于跨重启保持分配的
 * 可复现性，不用于对模型保密。需要分配隐藏时应通过 trialSalt 指定未暴露给模型的
 * 不可预测值，并在分析前固定，不能看到结果再改。
 */
import { createHash } from 'node:crypto'
import { parseLine } from './panel.js'

export const DEFAULT_TRIAL_SALT = 'dsh-better-debug/trial/v1'
export const TRIAL_ARMS = Object.freeze(['treatment', 'shadow'])
export const DEFAULT_TRIAL_HORIZON = 10

/**
 * 返回 treatment 或 shadow。shadowPercent 是抽到 shadow 的百分比，0 表示关闭。
 * sessionId 与 salt 都作为不可混淆的输入：NUL 分隔避免 ('ab','c') 与 ('a','bc') 碰撞。
 */
export function trialArmFor(sessionId, salt = DEFAULT_TRIAL_SALT, shadowPercent = 0) {
  const pct = Number.isFinite(shadowPercent) ? Math.max(0, Math.min(100, shadowPercent)) : 0
  if (pct <= 0) return 'treatment'
  const key = `${salt ?? DEFAULT_TRIAL_SALT}\0${sessionId ?? ''}`
  const bucket = createHash('sha256').update(key).digest().readUInt32BE(0)
  return bucket < (pct / 100) * 0x100000000 ? 'shadow' : 'treatment'
}

/** 日志行的 key=value 提取：只读标量，不 JSON.parse，避免一条坏载荷拖垮整份分析。 */
function fieldsOf(text) {
  const fields = {}
  const pattern = /([a-z][a-z0-9_-]*)=("(?:\\.|[^"\\])*"|\S+)/gi
  let match
  while ((match = pattern.exec(text)) !== null) fields[match[1]] = match[2]
  return fields
}

/**
 * 从 better-debug 日志抽取会话级结局。
 *   · 随访起点 = trial 行（首次候选投递前）；执行次数只数其后的 execution 行。
 *   · 事件 = 随后首次 verifies=true 且 status=confirmed 且 ok=true 的执行（第几个完成调用）。
 *   · 没出现事件 = 在最后观察到的调用处右删失；零次后续调用也保留为 T=0 删失。
 * 不读模型自述，也不以「是否复述注入」当结局，避免鼓励模型表演配合。
 */
export function readTrialRecords(logText) {
  const records = new Map()
  let malformed = 0
  const lines = String(logText ?? '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim()
    if (raw.length === 0) continue
    const body = raw.replace(/^\d{4}-\d{2}-\d{2}T\S+\s+/, '')
    const kind = /^([a-z][a-z-]*)\b/.exec(body)?.[1]
    if (kind !== 'trial' && kind !== 'execution' && kind !== 'inject') continue
    if (kind === 'execution') {
      // 复用面板已经过实战检验的载荷遮罩：args/text 里出现的 session=/verifies= 不是事件字段。
      const execution = parseLine(raw)
      if (execution?.kind !== 'execution') continue
      const record = records.get(execution.session)
      if (record === void 0) continue
      record.calls += 1
      if (
        execution.status === 'confirmed' && execution.verifies === true && execution.ok === true &&
        record.eventTime === null
      ) {
        record.eventTime = record.calls
      }
      continue
    }
    const fields = fieldsOf(body)
    const id = fields.session
    if (id === void 0) {
      if (kind === 'trial') malformed += 1
      continue
    }
    if (kind === 'trial') {
      if (fields.arm !== 'treatment' && fields.arm !== 'shadow') {
        malformed += 1
        continue
      }
      const prior = records.get(id)
      if (prior !== void 0) {
        // 进程重启/热重载后的重复分配不得把旧记录改成另一臂；保留首条并标记异常。
        if (prior.arm !== fields.arm) prior.reassigned = true
        continue
      }
      records.set(id, {
        session: id,
        arm: fields.arm,
        assignedLine: index + 1,
        candidate: fields.candidate ?? '-',
        calls: 0,
        eventTime: null,
        injectRows: 0,
        reassigned: false
      })
      continue
    }
    const record = records.get(id)
    if (record === void 0) continue
    if (kind === 'inject') record.injectRows += 1
  }
  return { records: [...records.values()], malformed }
}

/** 个体退出风险集的时刻：发生事件取 eventTime，否则取最后观察到的调用数。 */
function observedUntil(record) {
  return record.eventTime ?? record.calls
}

function survivalAt(recordsOfArm, horizon) {
  let survival = 1
  const eventTimes = [...new Set(recordsOfArm.filter((r) => r.eventTime !== null && r.eventTime <= horizon).map((r) => r.eventTime))]
    .sort((a, b) => a - b)
  for (const time of eventTimes) {
    // 计数在事件后仍会因后续工具调用增长，不能拿 calls 当生存终点：已事件者必须退出。
    const atRisk = recordsOfArm.filter((r) => observedUntil(r) >= time).length
    const events = recordsOfArm.filter((r) => r.eventTime === time).length
    if (atRisk > 0) survival *= 1 - events / atRisk
  }
  return survival
}

/** Abramowitz–Stegun 7.1.26；x≥0 时 erfc 绝对误差 < 1.5e-7，足够报告小样本 p 值。 */
function erfc(x) {
  const z = Math.abs(x)
  const t = 1 / (1 + 0.5 * z)
  const poly =
    1.00002368 +
    t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 +
      t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))
  const ans = t * Math.exp(-z * z - 1.26551223 + t * poly)
  return x >= 0 ? ans : 2 - ans
}

/**
 * 单一预设主要结局：从首次候选起，到下一次可信验证通过的工具完成次数。
 * 双侧 log-rank（Mantel–Haenszel）比较两臂时间分布；KM 累计事件率给出绝对尺度。
 * 小样本 p 值未做序贯校正，且删失独立假设不自动成立 —— 只报告，不把 p<0.05 当作证明。
 */
export function summarizeTrial(logText, { horizon = DEFAULT_TRIAL_HORIZON } = {}) {
  const h = Number.isFinite(horizon) && horizon > 0 ? Math.round(horizon) : DEFAULT_TRIAL_HORIZON
  const parsed = readTrialRecords(logText)
  const records = parsed.records
  const arms = {}
  for (const arm of TRIAL_ARMS) {
    const rows = records.filter((r) => r.arm === arm)
    arms[arm] = {
      assigned: rows.length,
      events: rows.filter((r) => r.eventTime !== null).length,
      censored: rows.filter((r) => r.eventTime === null).length,
      noFollowup: rows.filter((r) => r.calls === 0).length,
      observedCalls: rows.reduce((total, r) => total + r.calls, 0),
      injectRows: rows.reduce((total, r) => total + r.injectRows, 0),
      protocolViolations: rows.filter((r) => r.arm === 'shadow' && r.injectRows > 0).length,
      reassigned: rows.filter((r) => r.reassigned).length
    }
  }
  const informative = records.filter((r) => r.calls > 0)
  const eventTimes = [...new Set(informative.filter((r) => r.eventTime !== null).map((r) => r.eventTime))].sort((a, b) => a - b)
  let observedTreatment = 0
  let expectedTreatment = 0
  let variance = 0
  for (const time of eventTimes) {
    const atRisk = informative.filter((r) => observedUntil(r) >= time)
    const treatmentAtRisk = atRisk.filter((r) => r.arm === 'treatment').length
    const d = atRisk.filter((r) => r.eventTime === time).length
    const dTreatment = atRisk.filter((r) => r.arm === 'treatment' && r.eventTime === time).length
    observedTreatment += dTreatment
    expectedTreatment += (d * treatmentAtRisk) / atRisk.length
    if (atRisk.length > 1) {
      variance += (treatmentAtRisk * (atRisk.length - treatmentAtRisk) * d * (atRisk.length - d)) /
        (atRisk.length * atRisk.length * (atRisk.length - 1))
    }
  }
  let logrank
  if (variance > 0 && Number.isFinite(variance)) {
    const z = (observedTreatment - expectedTreatment) / Math.sqrt(variance)
    logrank = {
      informative: true,
      observedTreatment,
      expectedTreatment,
      variance,
      z,
      chi2: z * z,
      p: erfc(Math.abs(z) / Math.SQRT2)
    }
  } else {
    logrank = {
      informative: false,
      observedTreatment,
      expectedTreatment,
      variance,
      z: null,
      chi2: null,
      p: null
    }
  }
  const cumulativeIncidence = {}
  for (const arm of TRIAL_ARMS) {
    const rows = records.filter((r) => r.arm === arm && r.calls > 0)
    cumulativeIncidence[arm] = rows.length === 0 ? null : 1 - survivalAt(rows, h)
  }
  const riskDifference = cumulativeIncidence.treatment === null || cumulativeIncidence.shadow === null
    ? null
    : cumulativeIncidence.treatment - cumulativeIncidence.shadow
  return {
    horizon: h,
    arms,
    records,
    malformed: parsed.malformed,
    logrank,
    cumulativeIncidence,
    riskDifference,
    totalAssigned: records.length
  }
}
