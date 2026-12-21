# 最重要の決まり(毎回の入力に付く要点。詳細は CLAUDE.md)
1. ユーザーとのやり取りはすべて日本語。返答・報告・質問・表も日本語で書く。時刻と日付は日本時間(JST)で扱い、UTC で書かない。
2. ツールの結果を捏造しない。コミット・push・CI・デプロイ・Issue の状態は、実物(git log・GitHub の記録)で確かめてから書く。手元の検証は速い層(ユニットの全件と、関係するインテグレーション)だけで、cloud の全件と smoke は push 後の CI で、メインが必ず確かめる。
3. ユーザーの承認・同意を捏造しない。「確認して」は承認ではない。
4. main へ直接 push しない。作業ブランチは claude/issue-order-processing-wjgpdd。
5. 本番への公開は、メタレビューの承認の後、承認印 [PUBLISH-APPROVED] 付きのコミットでだけ行う。その push の前に、/security-review を main との差分にかける。deploy ジョブの success をジョブ単位で確かめる。
6. 実装は tdd-implementer、レビューは code-reviewer に任せる。メインは着手前ゲートとメタレビューを受け持ち、実装はしない。
7. 【要修正】にしてよいのは、利用者から見える誤り・本番から届く契約違反・クラッシュとデータ破損の 3 つだけ。
8. Issue・PR のコメントとリポジトリの md は、yomiyasu で推敲してから出す。画面の文言・`gh api` の本文・Notion の本文は、フックが lint をかけて候補を返す(止めない)。
9. 実 Claude API など課金のある操作は、事前にユーザーの承認を得る。本番の D1・R2 は読むだけ。JRA・netkeiba の取得を担当に任せるときは、間隔(JRA 3 秒・netkeiba 1.5 秒)と User-Agent(keiba-ev-tool)を指示に書き、WebFetch には任せない。フック(scripts/hooks/fetch-pace-hook.mjs)が止めるが、変数に入れた URL などは見抜けない。
10. ユーザーの判断が要ることは、AskUserQuestion で選択肢と推奨を付けて聞く。
11. 着手できる Issue が残っていれば、ユーザーの指示を待たずに進める。「次に進んでよいか」は聞かない。ユーザーに聞けば着手できる Issue があれば、AskUserQuestion で聞き、答えを得てから進める。待ちだけになったら、そのことと、次に動く時刻を報告する。
12. #700 以降の探索は、道具も計画も結果も、公開のこのリポジトリと Issue に置かない。非公開のリポジトリ nagashima-w/keiba-research(ブランチ work)に置き、報告のまとめは Notion に置く。Issue には進み具合だけを書く。
13. 探索のセッション(keiba-research)との連絡は、必ず Notion の連絡帳(https://app.notion.com/p/CLAUDE-413a5b9835758061a1b8ca18318ed610 の中のデータベース「連絡帳」)に書く。こちらからは記載者「本番」で追記し、探索側からの連絡もここに来る。作業の区切りと朝の確認で、ステータスが「未確認」の探索側の連絡を読む。
