/**
 * 冒烟测试用的 xterm 桩件。
 * xterm 在模块顶层就访问 document 做字符测量，Node 下无法导入；
 * 而本测试只关心「组件 setup 与模板渲染」是否正确，
 * 因此把浏览器专属依赖替换为空实现。
 */
export class Terminal {
  constructor(options) {
    this.options = options || {}
    this.cols = 80
    this.rows = 24
    this.buffer = { active: { length: 0, getLine: () => null } }
  }
  loadAddon() {}
  open() {}
  write() {}
  writeln() {}
  dispose() {}
  focus() {}
  onData() {
    return { dispose() {} }
  }
}
