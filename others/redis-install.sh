
#!/bin/bash
set -e

if [ "$EUID" -ne 0 ]; then
    echo "请使用 sudo 执行"
    exit 1
fi

echo "========== 安装 Redis =========="

apt update
apt install -y redis-server openssl

CONF="/etc/redis/redis.conf"

if [ ! -f "$CONF" ]; then
    echo "Redis 配置文件不存在: $CONF"
    exit 1
fi

# 备份配置
cp "$CONF" "${CONF}.bak.$(date +%Y%m%d%H%M%S)"

# 生成随机密码
REDIS_PASSWORD="123456"

# 清理旧配置，避免重复
sed -i -E \
'/^[[:space:]]*bind[[:space:]]/d;
 /^[[:space:]]*protected-mode[[:space:]]/d;
 /^[[:space:]]*requirepass[[:space:]]/d' "$CONF"

# 写入新配置
cat >> "$CONF" <<EOF

# Custom Redis Configuration
bind 0.0.0.0
protected-mode yes
requirepass ${REDIS_PASSWORD}
EOF

echo "========== 启动 Redis =========="

systemctl enable redis-server

if ! systemctl restart redis-server; then
    echo "Redis 启动失败，错误日志："
    journalctl -u redis-server -n 50 --no-pager
    exit 1
fi

sudo ufw allow 6379/tcp

# 测试连接
if redis-cli -h 127.0.0.1 \
    -a "$REDIS_PASSWORD" \
    --no-auth-warning ping | grep -q PONG; then

    echo ""
    echo "========== Redis 安装成功 =========="
    echo "地址: 127.0.0.1:6379"
    echo "密码: $REDIS_PASSWORD"
    echo ""
    echo "请妥善保存密码！"

else
    echo "Redis 连接测试失败"
    journalctl -u redis-server -n 50 --no-pager
    exit 1
fi
