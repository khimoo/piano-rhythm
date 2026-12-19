# piano-rhythm v2 設計（評価・改訂版）

最初のたたき台を設計の観点から評価し、構造を改めた。この文書は改訂後の設計と、各判断の根拠を示す。Phase 1 と Phase 2 は、この文書の「Phase 1 仕様」と「Phase 2 仕様」に従って実装した。

## 要件
1. 1 曲ごとに原本の `.mscz` を持ち、MuseScore で直接編集・`Ctrl+S` すると練習ソフトへ自動反映される
2. 横 1 行スクロールの大譜表（左端の音部記号・調号固定＋縦プレイヘッド固定＋コード記号＋リアルタイム音符色分け）を、既存の落ちものピアノロール＋88 鍵盤の上に同期表示する
3. `.wav` / `.mp3` / `.mp4` を曲に紐づけ、テンポ揺れのある実演奏も含めて楽譜と同期再生する
4. 調性の非破壊トランスポーズ（五線譜・コード・ピアノロール・ガイド音・MIDI 判定・可能ならメディア音声も連動）
5. 既存の MIDI 練習機能（手分け・Wait・正誤率リピート・後ろからモード・A–B ループ＋保存ブックマーク・判定オフセット）を維持する
6. NixOS の `desktop` と `spin713` の両方で同一構成（ホスト分岐なし）で動くこと（`pkgs.musescore` の依存追加は許容）

## 評価の要約

たたき台の大枠（1 曲 1 ディレクトリ、MusicXML 一本化、`PlayTick` を時計の主にする、Verovio）は妥当なので残す。次の 7 点を変えた。

| # | たたき台 | 問題 | 改訂 |
|---|---|---|---|
| 1 | 位置合わせの基準を `last_anchor_snapshot.json`（ホストローカルのキャッシュ）に置く | `manifest.json` は端末間で同期されるが、基準のスナップショットは同期されない。`spin713` が新しい `score.mscz` と `manifest.json` を同期で受け取ると、手元に比較元がなくブックマークを追従できない。片方のホストだけが正しく追従する状態になる | アンカーと「そのアンカーが合っていた版の小節指紋列」を同じ `manifest.json` に入れる。追従は `(保存時の指紋列, 現在の指紋列)` だけで決まる純関数にし、ホストローカルの状態を無くす |
| 2 | `ScoreIngestor` が `.mscz` を監視する常駐の監視役 | 監視スレッド、ブラウザへの通知、変換キューという 3 つの並行する役が状態を持つ | 監視役を置かない。ブラウザが現在の曲の `revision` を 1 秒ごとに問い合わせ、サーバーはその要求の中で `stat` を取り、変わっていれば変換する。変換は `sha256(.mscz)` をキーにしたメモ化した純関数になる |
| 3 | 「単一実行キュー」で MuseScore の設定破壊を防ぐ | 並行実行を直列化するのは、共有している設定ディレクトリを守るためでしかない | 共有を無くす。変換 1 回ごとに使い捨ての `HOME`・`XDG_*` を作る（実測で +0.25 秒程度）。直列化は不要になり、同じ `sha` の重複変換をまとめるだけにする |
| 4 | 変換キャッシュを `<song-slug>/` の下に置く | 曲名を変えると無駄に再変換し、同じ譜面を 2 曲に置くと 2 回変換する | キャッシュは内容アドレスにする。`$XDG_CACHE_HOME/piano-rhythm/mxl/<sha256>-<mscore版>.mxl` |
| 5 | 既存の `library/`（取り込み済み JSON）と D&D 取り込みの扱いが無い | 曲ディレクトリと `library/` の 2 系統が残り、「MuseScore で開く」が使える曲と使えない曲ができる | `library/` を廃止する。取り込みは `songs/<slug>/score.mscz` を作る操作にする。`.mxl` / `.musicxml` は取り込み時に `mscore -o` で `.mscz` にする。すべての曲が同じ形になる |
| 6 | `ScoreAddr = (measure_uid, pass_index, beat)` | MuseScore の MusicXML 出力には安定した小節 ID が無い。Phase 1 のブックマークは小節単位なので `beat` も使わない | Phase 1 のアンカーは `{measure, pass}`（書かれた小節の 0 始まり番号、繰り返しの何回目か）。`beat` は同期点を作る Phase 4 で足す |
| 7 | 他ホストが書いた未知のキーの扱いが無い | 2 台で版が違うと、古い版が `manifest.json` を書き戻すとき新しい版のキー（例: Phase 4 の `syncpoints`）を消す | `manifest.json` を書くときは未知のキーをそのまま残す。`version` を持たせる |

Phase 3 にも構造上の問題が 1 つある。Verovio に繰り返しを展開させると、繰り返しの展開がこちらの `PerformanceTimeline` と Verovio の 2 か所で別々に実装され、たたき台が避けたかった「五線譜とピアノロールの構造的なズレ」が再発する。展開はこちらの 1 か所だけで行い、Verovio には書かれたとおりの小節を描かせる。対応付けは `(measure, 拍の有理数位置)` で行う（Phase 3 の節を参照）。

## 改訂した構造

```text
$PIANO_RHYTHM_SONGS（既定は後述）
└── <slug>/
    ├── score.mscz        # 原本。MuseScore で直接編集する。唯一の正
    ├── manifest.json     # ユーザーが付けた情報（ブックマークなど）と、その基準になる小節指紋列
    └── media/            # Phase 4

$XDG_CACHE_HOME/piano-rhythm/
└── mxl/<sha256>-<mscore版>.mxl   # 内容アドレスの変換キャッシュ。消しても再生成できる
```

状態の持ち主は次のとおり。どの状態も持ち主は 1 つだけになる。

| 状態 | 持ち主 | 備考 |
|---|---|---|
| 楽譜 | `score.mscz`（MuseScore が書く） | サーバーは読むだけ |
| 演奏順の時間軸（チャート） | `score.mscz` の `sha256` から導く純関数 | ディスクとメモリにメモ化する。記憶する状態ではない |
| ブックマークと基準の指紋列 | `manifest.json`（サーバーが書く） | 読むときは新しい指紋列へ純関数で追従させ、ファイルには書かない |
| 最後に正しく変換できた版（Last-Known-Good） | サーバープロセスのメモリ（曲ごと） | 保存途中のファイルや壊れたファイルでは、前の版を出し続けてエラーを添える |
| 再生位置・ループ | ブラウザの `Practice`（`Transport`） | 変更なし |
| 移調（`TransposeSpec`） | ブラウザの `Practice` | 原本のチャートは `Practice.source` に置き、移調後のチャートは `source` と `TransposeSpec` から導く。Phase 2 を参照 |

`songs/` の場所は `PIANO_RHYTHM_SONGS`、次に書き込み可能ならリポジトリ直下の `songs/`、それ以外は `$XDG_DATA_HOME/piano-rhythm/songs` の順に決める（今の `library/` と同じ規則）。2 台で同期するときは `PIANO_RHYTHM_SONGS` を同期フォルダに向ける。

## Phase 1 仕様

### データの形

チャート（`Chart v1`）の各小節に、書かれた小節への参照を足す。
```text
bar = {number, start, end, num, den, beats, measure, pass}
  measure: 書かれた小節の 0 始まり番号（繰り返しを展開する前の位置）
  pass:    その小節が演奏順で何回目に出てくるか（1 始まり）
```
小節指紋は、書かれた各小節の内容（拍子、全パートの音符の `(音高, 小節内の開始位置, 長さ, 譜表)`、コード記号）の `sha256` の先頭 16 桁とする。小節番号は指紋に含めない（途中に小節を足すと後ろの番号がすべて変わるため）。

`manifest.json`:
```json
{
  "version": 1,
  "measure_hashes": ["9f2c…", "…"],
  "bookmarks": [{"name": "小節 3–5", "a": {"measure": 2, "pass": 1}, "b": {"measure": 4, "pass": 1}}]
}
```
`measure_hashes` は、`bookmarks` を保存した時点の楽譜の指紋列。未知のキーは読み書きで保存する。

### 追従（rebase）

`rebase(anchor, old_hashes, new_hashes)` は純関数で、`difflib.SequenceMatcher(autojunk=False)` の区間を使う。
- `equal` の区間にある小節は対応する位置へ移す。
- `replace` の区間（音を 1 つ直した小節など）は区間内の相対位置を保ち、新しい区間の長さに収める。
- `delete` の区間にある小節は、その位置に今ある小節（新しい区間の先頭）へ移す。末尾を越えたら最後の小節にする。
- 移した `(measure, pass)` が演奏順に無ければ、同じ `measure` の最初の出現、それも無ければそれ以降で最も近い小節にする。この解決はブラウザ側で `chart.bars` に対して行う。

サーバーは読むたびに追従を計算するだけで、`manifest.json` には書かない。ブックマークを保存したときだけ、現在の指紋列と一緒に書く。2 台が同じ版に対して計算すれば同じ結果になる。

### 変換パイプライン（`musescore.py`）

- 実行ファイルは `PIANO_RHYTHM_MSCORE`、無ければ `PATH` の `mscore`。Nix パッケージでは wrapper が `pkgs.musescore` の絶対パスを設定する。「MuseScore で開く」も同じ実行ファイルを使い、編集する版と変換する版を揃える。
- 1 回の変換ごとに一時ディレクトリを作り、`HOME`・`XDG_CONFIG_HOME`・`XDG_DATA_HOME`・`XDG_CACHE_HOME`・`XDG_RUNTIME_DIR`（0700）をその中に向ける。`QT_QPA_PLATFORM=offscreen`・`MU_QT_QPA_PLATFORM=offscreen`・`SKIP_LIBJACK=1` を設定し、環境はこれと `PATH`・`LANG` だけにする。
- 新しいプロセスグループで起動し、20 秒で `killpg`（`SIGKILL`）する。終了コードが 0 で出力ファイルが空でないときだけ成功とする。
- 出力は一時名で書き、`os.replace` で内容アドレスの名前に移す。キャッシュがあれば実行しない。`mscore --version` はプロセスごとに 1 回だけ読む。
- 同じ `sha` の変換が同時に来たら 1 回にまとめる（`sha` ごとのロック）。違う曲の変換は並行してよい。
- 実測（MuseScore 4.7.7、このマシン）: 1 回の変換は約 0.9〜1.1 秒。

### 曲の読み込み（`songs.py`）

- `Songs.chart(slug)` は `score.mscz` の `(st_mtime_ns, st_size, st_ino)` で `sha256` をメモ化し、`sha` から MusicXML、MusicXML からチャートを導く。
- 変換に失敗したら、その曲の Last-Known-Good があればそれを返し、`error` に理由を入れる。無ければエラーにする。失敗した `sha` は覚えておき、ファイルが変わるまで再変換しない（保存途中のファイルで変換を繰り返さないため）。
- `slug` は 1 つのパス要素で、`[\w-]+` に一致し、`.` で始まらないもの。それ以外のディレクトリは一覧に出さない。
- 取り込み（D&D・「＋ 開く」）は一時ディレクトリに `score.mscz` を作って検証し、`rename` で `songs/<slug>/` に置く。`slug` はファイル名から作り、空になれば `song-<sha 先頭8桁>` にする。同じ `slug` があって中身が同じならそれを返し、違えば `-2`、`-3` と番号を付ける。

### HTTP API

| メソッドとパス | 内容 |
|---|---|
| `GET /api/charts` | 曲ディレクトリの一覧 |
| `GET /api/songs/<slug>` | `{chart, revision, bookmarks, error?}`。`bookmarks` は現在の版へ追従済み |
| `GET /api/songs/<slug>/revision` | `{revision, error?}`。ホットリロード用の軽い問い合わせ |
| `PUT /api/songs/<slug>/bookmarks` | 本文 `{revision, bookmarks}`。`revision` が現在と違えば 409 |
| `POST /api/songs/<slug>/open` | MuseScore（GUI）で `score.mscz` を開く。利用者の通常の環境で起動する |
| `POST /api/songs?name=<file>` | 取り込み。`/api/convert` を置き換える |

書き込み系は今の `POST` と同じ `Host` と `Origin` の検査を通す。

### ブラウザ

- 曲を選ぶと `/api/songs/<slug>` を読み込み、1 秒ごとに `revision` を問い合わせる。`revision` が変わったらチャートを読み直し、再生位置（秒）を新しい長さに収めて保ち、A–B ループは選んでいた範囲をアンカーで解決し直す。
- 設定の「A–B 小節ループ」の下にブックマークの選択、「保存」、「削除」を置く。選ぶと A と B を設定してループを有効にする。
- 操作バーに「MuseScore で開く」を置く。曲ディレクトリの曲だけで有効。
- 変換エラーは今のステータス表示に出す。Last-Known-Good で練習は続けられる。

### 消すもの
- `.mscx` パーサー（`parse_mscx` とその補助関数、`.mscz` 直接読み込み）とそのテスト・フィクスチャ
- `library/`、`Library` クラス、`/api/convert`
- README の `.mscz` 直接読み込みの説明

既存の `library/import-*.json` は元の譜面を持たないので曲ディレクトリへ移せない。読まなくなるだけで、ファイルは消さない。

### テスト（2 層）
1. **MuseScore を使わない層**（常に実行）: コミットしたフィクスチャ（MuseScore 4.7.7 が書いた `.mxl` と `.mscz`）でパーサー、小節指紋、`measure`/`pass`、追従の純関数、`manifest.json` の未知キー保存、HTTP API（変換関数を差し替える）を検査する。
2. **MuseScore を使う層**（`mscore` が無ければ理由を出してスキップ）: 実際の `mscore -o` で変換、キャッシュの再利用、`score.mscz` の差し替えで `revision` が変わること、壊れたファイルで Last-Known-Good を返すこと、小節を挿入した版でブックマークが追従することを検査する。

既存の `python3 -m unittest`、`node --test`、`node tests/e2e/run.mjs`、`python3 -m tests.launcher_smoke` も通す。e2e は曲ディレクトリの取り込み、ブックマークの保存と再読み込み後の復元、ファイル差し替えによるホットリロードを確かめる。

### Nix
`pkgs.musescore` は `makeWrapper` で `PIANO_RHYTHM_MSCORE` に設定し、利用者のプロファイルには入れない。インストール時のテストは `pkgs.musescore` を入力に足し、サンドボックスで 2 層目も実行できるか試す。実行できなければ 1 層目だけにして理由を残す。

## Phase 2 仕様（移調）

### データの形

チャートを `Chart v2` にし、移調に要る表記の情報を足した。
```text
keys   = [{time, fifths, mode}]      演奏順。最初は time 0。fifths は実音（−7〜7）
chords = [{time, root, quality, bass}]
  root, bass: 綴られた音名（例 E♭）か null。N.C. は root が null で quality が "N.C."
```
- `fifths` は MusicXML の `<key><fifths>` と `<mode>` を読む。移調楽器のパートは書かれた調なので、`<transpose><chromatic>` から実音の調に直す。調号の無い楽譜は `{0, major}` にする。調の変化は、テンポと同じく繰り返しの展開に沿って並べる。
- コード記号は表示用の文字列をやめ、ルート・種類・ベースに分けた。表示する文字列はブラウザで組み立てる。
- 小節指紋は今までと同じ文字列から作るので、Phase 1 で保存したブックマークはそのまま追従する。

`TransposeSpec = {semitones, steps, fifths}` は 1 つの音程を表す。`semitones` は −12〜12 の整数、`steps` は音名が何文字動くか、`fifths` は調号の変化量。
- 移調後の調は、主調（`keys[0]`）に `semitones` を足した調のうち、調号が 6 個以下のものにする。6 個ずつで並ぶとき（例: ハ長調から 6 半音）は、元の調がシャープ系か上への移調ならシャープ、それ以外はフラットにする。
- `steps` と `fifths` はこの主調の組から 1 回だけ決め、曲中のすべての調・音符・コードに同じ音程を当てる。転調した区間も、元の楽譜と同じ関係を保つ。

### 綴り
- 音符とコードのルート・ベースは、書かれた音名の文字を `steps` だけ動かし、変化記号は移調後のピッチとの差から決める。例: 変ホ長調の `F♯4` を −1 するとニ長調の `E♯4` になり、`F4` にはしない。ピッチの足し算だけで綴りを作ると、調号と合わない綴りになるため。
- 変化記号が 3 つ以上になるときと、元の表記が無い音（移調楽器のパートなど）は、移調後の調がフラット系ならフラット、それ以外はシャープで綴る。

### 88 鍵の範囲外
移調で 21〜108 の外に出た音は、オクターブ単位で範囲内に戻す。落とすと旋律が途切れ、判定できない音が残るため。戻した結果、同じ時刻・同じ音高の音と重なったら 1 つにまとめる（1 回の打鍵で 2 つは弾けないため）。戻した音の数はチャートの警告に足し、ステータス表示に出す。

### 持ち主と流れ
- `Practice` が `source`（サーバーから来たチャート）と `transpose` を持ち、`chart = transposeChart(source, transpose)` を導く。判定（`Judge`）、ピアノロール、お手本音、片手の伴奏音はどれも `game.chart` を読むので、移調はここ 1 か所で全部に効く。MIDI・PC キー・画面の鍵盤は物理的な鍵盤の音高をそのまま送り、移調後のチャートと照らす。
- `Practice.setTranspose(semitones, atMs)` は時刻を変えないので、小節・A–B ループ・後ろから練習の開始小節・再生速度・判定オフセット・判定する手・Wait の状態は保つ。判定は現在位置から新しい音高で取り直す（`seek` と同じ扱い）。
- 操作バーには移調量（`+2`、`−3`、`±0`）だけを出し、調名は出さない。調号の無い曲や転調する曲で、主調の名前が誤解を招くため。
- ホットリロードでは、古い `Practice` の `transpose.semitones` を新しい `Practice` に渡す。曲を選び直したときは原調に戻す。移調量は `manifest.json` にも `localStorage` にも保存しない。
- 移調はブラウザの中だけで行い、サーバーは `score.mscz` を読むだけで書かない。ブックマークは書かれた小節で保存するので、移調とは関係しない。

### 後の Phase との関係
- **Phase 3 大譜表**: Verovio にも同じ `TransposeSpec` を渡す。`(semitones, steps)` は音程名（例 `(2, 1)` は長 2 度 `M2`、`(3, 2)` は短 3 度 `m3`）と 1 対 1 に対応し、Verovio の `transpose` オプションに渡せる。五線譜の調号は `keys` の `fifths` に `TransposeSpec.fifths` を足したものと一致する。
- **Phase 4 メディア**: 音声のピッチシフト量は `2^(semitones/12)` で、同じ `TransposeSpec` から取る。

## Phase 3 以降の注意点（改訂）

- **Phase 3 大譜表**: Verovio には書かれたとおりの楽譜を描かせ、繰り返しを展開させない。`renderToTimemap()` は書かれた小節の中の `qstamp`（有理数拍）で使い、チャートの `bar.measure` と小節内の拍位置で対応付ける。演奏順はチャートだけが持つ。MuseScore の MusicXML には安定した音符 ID が無いので、音符の対応は `(measure, 譜表, 拍位置, 音高)` で取る。
- **Phase 4 メディア**: `syncpoints` は `{measure, pass, beat, media_sec}` で、同じ `measure_hashes` で追従させる。曲の長さが変わった後ろの同期点に `drift_suspect` を立てる考えは残す。

## 事前調査で見つかったリスク
- **MuseScore 4.6+ ヘッドレス**: `QT_QPA_PLATFORM=offscreen` だけでは `xcb` に上書きされる。`MU_QT_QPA_PLATFORM=offscreen` も設定する（`MuseScore#30247`）。
- **GUI と同時に実行したときの競合・ハング**: 共有設定の `known_audio_plugins.json` の破壊（`#35382`）と、終了時のオーディオ解放のハング（`#32259`）。変換ごとの使い捨て設定ディレクトリ、`SKIP_LIBJACK=1`、プロセスグループごとの強制終了、Last-Known-Good で防ぐ。
- **MusicXML 出力の癖**: `measure/@number` が整数でないことがある（`"X1"` など）。2 番括弧の頭で `<tie type="stop"/>` が抜けることがある（`<tied type="stop"/>` も読む、`#35965`）。今のパーサーはどちらにも対応している。Verovio とは `tstamp`（ms）ではなく有理数拍の `qstamp` で橋渡しする。
- **保存途中のファイル**: `Ctrl+S` の途中の `.mscz` を変換すると失敗する。失敗した `sha` を覚えて再試行せず、Last-Known-Good を出し続け、次にファイルが変わったときに変換する。
- **同期の衝突**: 2 台で同時にブックマークを保存すると、同期ツールが衝突ファイルを作る。利用者は 1 人なので許容し、衝突ファイルは読まない。

## 段階
- **Phase 1**: 曲ディレクトリ、隔離した `mscore -o`、`.mscx` パーサーと `library/` の廃止、「MuseScore で開く」と問い合わせによるホットリロード、追従するブックマークの保存、`flake.nix` への `pkgs.musescore` 追加、2 層テスト
- **Phase 2**: 非破壊トランスポーズ（`Chart v2` の `keys` と分解したコード記号、`Practice` が持つ `TransposeSpec`、操作バーの移調コントロール）
- **Phase 3**: 横 1 行スクロールの大譜表（Verovio WASM、展開しない描画）
- **Phase 4**: 音声・動画、HTTP `Range`、`SyncMap` と同期点 UI、`SignalsmithStretch.mjs`、`WaitMediaPolicy`
