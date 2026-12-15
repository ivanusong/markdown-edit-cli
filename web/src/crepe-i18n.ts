import { Crepe, CrepeFeature } from '@milkdown/crepe';

// Crepe 不导出 featureConfigs 的类型，从构造函数推导，升级后仍能跟着变。
type CrepeFeatureConfigs = NonNullable<
  NonNullable<ConstructorParameters<typeof Crepe>[0]>['featureConfigs']
>;

/**
 * Crepe 内置界面的中文文案：斜杠菜单、浮动工具栏、链接输入、图片上传、代码块搜索/预览。
 * 只含纯文案，行为配置（proxyDomURL、onUpload 等）由调用处在展开后自行合并：
 *
 * ```ts
 * featureConfigs: { ...zhCrepeFeatures, [Crepe.Feature.ImageBlock]: { proxyDomURL } }
 * ```
 */
export const zhCrepeFeatures = {
  [CrepeFeature.BlockEdit]: {
    textGroup: {
      label: '文本',
      text: { label: '正文' },
      h1: { label: '一级标题' },
      h2: { label: '二级标题' },
      h3: { label: '三级标题' },
      h4: { label: '四级标题' },
      h5: { label: '五级标题' },
      h6: { label: '六级标题' },
      quote: { label: '引用' },
      divider: { label: '分隔线' },
    },
    listGroup: {
      label: '列表',
      bulletList: { label: '无序列表' },
      orderedList: { label: '有序列表' },
      taskList: { label: '任务列表' },
    },
    advancedGroup: {
      label: '高级',
      image: { label: '图片' },
      codeBlock: { label: '代码块' },
      table: { label: '表格' },
      math: { label: '公式' },
    },
  },
  [CrepeFeature.Toolbar]: {
    boldLabel: '粗体',
    italicLabel: '斜体',
    strikethroughLabel: '删除线',
    codeLabel: '行内代码',
    latexLabel: '行内公式',
    linkLabel: '链接',
  },
  [CrepeFeature.LinkTooltip]: {
    inputPlaceholder: '粘贴链接…',
  },
  [CrepeFeature.ImageBlock]: {
    inlineUploadButton: '上传',
    inlineUploadPlaceholderText: '或粘贴链接',
    blockUploadButton: '上传文件',
    blockUploadPlaceholderText: '或粘贴链接',
    blockCaptionPlaceholderText: '图片说明',
    blockConfirmButton: '确认',
  },
  [CrepeFeature.CodeMirror]: {
    searchPlaceholder: '搜索语言',
    noResultText: '无结果',
    copyText: '复制',
    previewLabel: '预览',
    previewLoading: '加载中…',
    previewToggleText: (previewOnlyMode: boolean) =>
      previewOnlyMode ? '编辑' : '隐藏',
  },
} satisfies CrepeFeatureConfigs;
