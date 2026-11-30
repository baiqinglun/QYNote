import { useState } from "react";
import { NoteEditorContainer } from "./components/NoteEditor";
import { NoteList } from "./components/NoteList";
import { RecoveryBanner } from "./components/RecoveryBanner";

/** 双栏布局：左列表 + 右编辑器（design.md §8）。 */
function App(): JSX.Element {
  const [selectedId, setSelectedId] = useState<string | null>(null);

  return (
    <div className="flex h-screen flex-col bg-slate-50 text-slate-900">
      <RecoveryBanner />
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-72 flex-col border-r border-slate-200 bg-white">
          <NoteList selectedId={selectedId} onSelect={setSelectedId} />
        </aside>
        <main className="flex min-w-0 flex-1 flex-col">
          {selectedId === null ? (
            <div className="flex flex-1 items-center justify-center">
              <div className="-mt-24 text-slate-400">
                从左侧选择一条笔记，或新建卡片 / 长笔记
              </div>
            </div>
          ) : (
            <NoteEditorContainer
              key={selectedId}
              id={selectedId}
              onDeleted={() => setSelectedId(null)}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
