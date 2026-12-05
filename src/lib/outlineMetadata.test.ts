import { readOutlineMetadata, writeOutlineMetadata } from './outlineMetadata';
import { parseOutlineBody, replaceOutlineLineText, moveOutlineNode } from './outline';
const meta = { icon: '⭐', note: '# 标题\n- 内容' };
const line = writeOutlineMetadata('- First', meta);
function check(ok: boolean) { if (!ok) throw new Error('metadata regression'); }
check(JSON.stringify(readOutlineMetadata(line)) === JSON.stringify(meta));
check(parseOutlineBody(line)[0]?.text === 'First');
const edited = replaceOutlineLineText(line, 0, 'Changed');
check(parseOutlineBody(edited)[0]?.text === 'Changed');
check(readOutlineMetadata(edited).note === meta.note);
const moved = moveOutlineNode(`${line}\n- Second`, 0, 1);
check(readOutlineMetadata(moved.body.split('\n')[1] ?? '').note === meta.note);
console.log('node metadata tests passed');

const punctuation = { icon: "💡", note: "Don't stop! (test) *ok*" };
const punctuatedLine = writeOutlineMetadata("- 标题", punctuation);
if (JSON.stringify(readOutlineMetadata(punctuatedLine)) !== JSON.stringify(punctuation)) throw new Error("标点备注必须往返");
