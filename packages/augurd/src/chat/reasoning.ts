export function splitReasoning(emit: (kind: 'think' | 'delta', text: string) => void) {
  let inThink = false, carry = '';
  const write = (text: string) => { if (text) emit(inThink ? 'think' : 'delta', text); };
  return {
    push(text: string): void {
      let s = carry + text;
      carry = '';
      while (s) {
        const tag = inThink ? '</think>' : '<think>', at = s.indexOf(tag);
        if (at >= 0) {
          write(s.slice(0, at));
          inThink = !inThink;
          s = s.slice(at + tag.length);
          continue;
        }
        // A tag can start in one provider chunk and finish in the next.
        let hold = Math.min(tag.length - 1, s.length);
        while (hold > 0 && !tag.startsWith(s.slice(-hold))) hold--;
        write(s.slice(0, s.length - hold));
        carry = s.slice(s.length - hold);
        break;
      }
    },
    flush(): void { write(carry); carry = ''; },
  };
}
