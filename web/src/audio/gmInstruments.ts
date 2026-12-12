/**
 * Concise, idiomatic Chinese General MIDI (GM1) instrument names for programs 0..127
 * plus curated practical options for Legato's track & guide instrument selectors.
 */

export const GM_INSTRUMENT_NAMES_ZH: readonly string[] = [
  // 0–7: Piano
  '大钢琴', '明亮钢琴', '电大钢琴', '酒吧钢琴', '电钢琴 1', '电钢琴 2', '羽管键琴', '击弦古钢琴',
  // 8–15: Chromatic Percussion
  '钢片琴', '钟琴', '八音盒', '颤音琴', '马林巴', '木琴', '管钟', '扬琴',
  // 16–23: Organ
  '拉杆风琴', '敲击风琴', '摇滚风琴', '教堂管风琴', '簧风琴', '手风琴', '口琴', '探戈手风琴',
  // 24–31: Guitar
  '尼龙吉他', '钢弦吉他', '爵士电吉他', '清音电吉他', '闷音电吉他', '过载吉他', '失真吉他', '吉他泛音',
  // 32–39: Bass
  '原声贝斯', '指弹电贝斯', '拨片电贝斯', '无品贝斯', '击弦贝斯 1', '击弦贝斯 2', '合成贝斯 1', '合成贝斯 2',
  // 40–47: Strings
  '小提琴', '中提琴', '大提琴', '低音提琴', '颤弓弦乐', '拨奏弦乐', '竖琴', '定音鼓',
  // 48–55: Ensemble
  '弦乐合奏 1', '弦乐合奏 2', '合成弦乐 1', '合成弦乐 2', '人声合唱 Ah', '人声合唱 Oh', '合成人声', '管弦齐奏',
  // 56–63: Brass
  '小号', '长号', '大号', '弱音小号', '圆号', '铜管组', '合成铜管 1', '合成铜管 2',
  // 64–71: Reed
  '高音萨克斯', '中音萨克斯', '次中音萨克斯', '上低音萨克斯', '双簧管', '英国管', '巴松管', '单簧管',
  // 72–79: Pipe
  '短笛', '长笛', '竖笛', '排箫', '瓶笛', '尺八', '哨笛', '陶笛',
  // 80–87: Synth Lead
  '方波合成主奏', '锯齿合成主奏', '汽笛合成主奏', '吹管合成主奏', '吉他合成主奏', '人声合成主奏', '五度合成主奏', '贝斯合成主奏',
  // 88–95: Synth Pad
  '新世纪铺底', '温暖铺底', '复音合成铺底', '合唱铺底', '弓弦铺底', '金属铺底', '光环铺底', '扫频铺底',
  // 96–103: Synth Effects
  '雨滴音效', '原声电影', '水晶音效', '氛围音效', '明亮音效', '精灵音效', '回声效果', '科幻音效',
  // 104–111: Ethnic
  '西塔琴', '班卓琴', '三味线', '日本筝', '卡林巴', '风笛', '民族提琴', '唢呐',
  // 112–119: Percussive
  '叮当铃', '阿哥哥铃', '钢鼓', '木鱼', '太鼓', '旋律鼓', '合成鼓', '反向镲片',
  // 120–127: Sound Effects
  '吉他滑品声', '呼吸声', '海浪声', '鸟鸣声', '电话铃', '直升机', '掌声', '枪声',
] as const

export interface CuratedGmOption {
  program: number
  label: string
}

export const CURATED_GM_OPTIONS: readonly CuratedGmOption[] = [
  { program: 0, label: '大钢琴' },
  { program: 4, label: '电钢琴' },
  { program: 16, label: '拉杆风琴' },
  { program: 24, label: '尼龙吉他' },
  { program: 27, label: '清音电吉他' },
  { program: 29, label: '过载吉他' },
  { program: 30, label: '失真吉他' },
  { program: 32, label: '原声贝斯' },
  { program: 33, label: '指弹电贝斯' },
  { program: 48, label: '弦乐合奏' },
  { program: 61, label: '铜管组' },
  { program: 64, label: '高音萨克斯' },
  { program: 65, label: '中音萨克斯' },
  { program: 66, label: '次中音萨克斯' },
  { program: 73, label: '长笛' },
  { program: 81, label: '合成主奏' },
  { program: 89, label: '温暖铺底' },
] as const

/** Return concise Chinese General MIDI instrument name for any GM program (0..127). */
export function gmProgramLabel(program: number): string {
  const idx = Math.max(0, Math.min(127, Math.round(program)))
  return GM_INSTRUMENT_NAMES_ZH[idx] ?? `音色 ${idx}`
}
