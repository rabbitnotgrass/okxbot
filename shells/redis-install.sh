
#!/bin/bash
set -e

if [ "$EUID" -ne 0 ]; then
    echo "请使用 sudo 执行"
    exit 1
fi

echo "========== 安装 Redis =========="

apt update
apt install -y redis-server openssl

# 生成随机密码
REDIS_PASSWORD=$(openssl rand -base64 32)

# 备份配置
cp /etc/redis/redis.conf /etc/redis/redis.conf.bak

# 修改监听地址
sed -i 's/^bind .*/bind 0.0.0.0 -::/' /etc/redis/redis.conf

# 开启密码认证
if grep -qE '^[[:space:]]*#?[[:space:]]*requirepass' /etc/redis/redis.conf; then
    sed -i "s/^[[:space:]]*#\?[[:space:]]*requirepass.*/requirepass ${REDIS_PASSWORD}/" /etc/redis/redis.conf
else
    echo "requirepass ${REDIS_PASSWORD}" >> /etc/redis/redis.conf
fi

# 关闭保护模式（通过密码认证）
sed -i 's/^protected-mode yes/protected-mode no/' /etc/redis/redis.conf

# 启动 Redis
systemctl enable redis-server
systemctl restart redis-server

# 测试连接
if redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping | grep -q PONG; then
    echo ""
    echo "========== Redis 安装成功 =========="
    echo "地址: $(hostname -I | awk '{print $1}'):6379"
    echo "密码: $REDIS_PASSWORD"
    echo ""
    echo "请保存好密码！"
else
    echo "Redis 启动失败"
    journalctl -u redis-server -n 50 --no-pager
    exit 1
fi
