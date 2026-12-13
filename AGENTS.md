## 開発ルール

作業を始める前に、https://raw.githubusercontent.com/philtzjp/startingpoint/main/START.md を curl で取得して全文を読み、書かれている手順に従ってください。

`vp` コマンドがなければ、[Vite+](https://viteplus.dev/) を入れてください。

スキルは `vp install` のたびに入り直します。入れるスキルは `package.json` の `skills` に書きます。`vp install` をせずに入れ直すときは、リポジトリの直下で次を実行します。

```sh
vp run skills
```

## コメント

コードにコメントを書きません。`vite.config.ts` の `no-comments/disallowComments` が、lint の抑制や fallow の除外などの指示コメントを除いて止めます。

## デプロイ

本番のデプロイは CI の `deploy` workflow を `workflow_dispatch` で手で起動したときだけ行います。push や定期では動かしません。手元から `wrangler deploy` や `pnpm deploy` を実行しません。エージェントは、頼まれた作業の中でデプロイもリモートへのマイグレーションも実行しません。pnpm 11.0 以降と 12.6 以降は、`package.json` に `deploy` という名前のスクリプトがあると組み込みの `pnpm deploy` の代わりに実行するので、`deploy` `clean` `setup` `rebuild` `tasks` という名前のスクリプトを置きません。組み込みの `pnpm deploy` が要るときは `pnpm pm deploy` を使います。
