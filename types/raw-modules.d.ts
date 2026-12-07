/**
 * Vite 的 `?raw` 后缀：把文件内容当字符串导入。
 *
 * 只给测试用（把 migrations/0001_init.sql 原样喂给 D1），
 * 所以不引 `vite/client` 那一整套类型，只声明这一个后缀。
 */
declare module '*.sql?raw' {
	const content: string
	export default content
}
