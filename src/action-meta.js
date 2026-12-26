// 底层动作的元数据。它们只在 advanced / help 的应急入口里露出来；
// 正常桌面任务应走 engine.js 里的高层意图。
export const ACTION_GROUPS = ['看/采集', '准备', '操作', 'playbook']

export const ACTION_META = {
  screen_shot: {
    group: '看/采集',
    risk: '只读',
    summary: '截主屏（默认 ≤1280×720）并返回图片和坐标映射；可选 OCR 区域',
  },
  screen_tile: {
    group: '看/采集',
    risk: '只读',
    summary: '按瓦片 ID 取原生分辨率放大块',
  },
  screen_controls: {
    group: '看/采集',
    risk: '只读',
    summary: '读取前台窗口的 UI Automation 控件和 U 编号',
  },
  screen_act: {
    group: '操作',
    risk: '操作',
    summary: '按控件批量执行 UIA 动作',
  },
  whale_app: {
    group: '操作',
    risk: '操作',
    summary: '应用级控制内部执行器：list/open/focus/close（关闭默认正常请求，force 才强杀）',
  },
  screen_click: {
    group: '操作',
    risk: '操作',
    summary: '点击；支持坐标、图片坐标、控件 ref 或文字目标',
  },
  screen_prepare: {
    group: '准备',
    risk: '准备',
    summary: '按文字找目标、滚动露出、平滑移鼠标；不点击、不输入',
  },
  screen_move: {
    group: '准备',
    risk: '准备',
    summary: '把鼠标平滑移到指定位置',
  },
  screen_drag: {
    group: '操作',
    risk: '操作',
    summary: '从一处拖到另一处',
  },
  screen_scroll: {
    group: '准备',
    risk: '准备',
    summary: '在指定位置平滑滚动滚轮',
  },
  screen_type: {
    group: '操作',
    risk: '操作',
    summary: '向当前前台窗口输入文本（支持中文）',
  },
  screen_key: {
    group: '操作',
    risk: '操作',
    summary: '按一个键',
  },
  screen_hotkey: {
    group: '操作',
    risk: '操作',
    summary: '按组合键，如 ["ctrl","s"]',
  },
  screen_sequence: {
    group: '操作',
    risk: '操作',
    summary: '一次调用按顺序执行多个低层动作（最多 24 步）',
  },
  screen_stream_start: {
    group: '看/采集',
    risk: '只读',
    summary: '开始连续采集（默认 5fps）',
  },
  screen_stream_stop: {
    group: '看/采集',
    risk: '只读',
    summary: '停止连续采集',
  },
  screen_stream_frames: {
    group: '看/采集',
    risk: '只读',
    summary: '取连续采集的最近帧；没在采集时会短采 1.5 秒',
  },
  screen_mode: {
    group: '看/采集',
    risk: '配置',
    summary: '查询或切换采集模式 default/continuous',
  },
  whale_playbook_list: {
    group: 'playbook',
    risk: '只读',
    summary: '查看已记住的 playbook 摘要',
  },
  whale_playbook_get: {
    group: 'playbook',
    risk: '只读',
    summary: '读取一条 playbook 的完整内容和使用统计',
  },
  whale_playbook_save: {
    group: 'playbook',
    risk: '存储',
    summary: '新增或更新一条 playbook',
  },
  whale_playbook_note: {
    group: 'playbook',
    risk: '存储',
    summary: '记录一次 playbook 使用成功或失败',
  },
  whale_playbook_delete: {
    group: 'playbook',
    risk: '存储',
    summary: '删除一条过时或持续失败的 playbook',
  },
  whale_playbook_apply: {
    group: 'playbook',
    risk: '准备',
    summary: '执行一条 playbook 的 prep 低风险准备动作；不点击、不输入',
  },
}
