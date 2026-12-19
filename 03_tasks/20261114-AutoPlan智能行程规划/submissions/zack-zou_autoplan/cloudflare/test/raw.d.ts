// Vite 的 ?raw 导入：以字符串形式读取文件内容（测试中用于执行 D1 迁移）
declare module "*.sql?raw" {
	const content: string;
	export default content;
}
