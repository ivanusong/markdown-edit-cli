import { keymapCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { headingKeymap, headingSchema } from '@milkdown/kit/preset/commonmark';
import { joinBackward } from '@milkdown/kit/prose/commands';

export function configureHeadingBackspace(ctx: Ctx) {
  ctx.update(headingKeymap.key, keys => ({
    ...keys,
    DowngradeHeading: { shortcuts: [] },
  }));
  ctx.get(keymapCtx).add({
    key: 'Backspace',
    priority: 60,
    onRun: () => (state, dispatch) => {
      const { empty, $from } = state.selection;
      if (!empty || $from.parentOffset || $from.parent.type !== headingSchema.type(ctx)) return false;
      // Milkdown's joinTextblockBackward would turn the heading into the preceding empty paragraph.
      return $from.pos === 1 || joinBackward(state, dispatch);
    },
  });
}
