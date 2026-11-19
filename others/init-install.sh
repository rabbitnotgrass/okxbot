#!/bin/bash

# 更新包列表
sudo apt-get update

# 安装 Git
sudo apt-get install -y git

# 安装 nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.2/install.sh | bash

# 加载 nvm
export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh" # This loads nvm

# 安装 Node.js 18 版本
nvm install 18

# 设置默认的 Node.js 版本为 18
nvm use 18
nvm alias default 18

# 安装 pm2 全局
npm install -g pm2

# 输出 Node.js、npm、pm2 和 Git 的版本以验证安装
echo "Node.js version: $(node -v)"
echo "npm version: $(npm -v)"
echo "pm2 version: $(pm2 -v)"
echo "Git version: $(git --version)"

# 生成 SSH 密钥，使用 ed25519 算法并命名为 "Gitee SSH Key"
ssh-keygen -t ed25519 -C "Gitee SSH Key" -f ~/.ssh/id_ed25519 -N "" <<< y >/dev/null 2>&1

# 添加 SSH 密钥到 ssh-agent 并设置为 Git 使用
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_ed25519

# 输出生成的公钥（你可以手动将其添加到 Gitee 或其他服务）
echo "Your new SSH public key (add this to Gitee or other services):"
cat ~/.ssh/id_ed25519.pub

echo "Node.js 18, npm, pm2, Git, and SSH key have been installed and configured successfully."

# 下载最新版Chrome
# wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb

# # 安装.deb包
# sudo apt install ./google-chrome-stable_current_amd64.deb

# # 修复依赖问题（如有）
# sudo apt --fix-broken install