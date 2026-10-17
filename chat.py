#!/usr/bin/env python3
"""간단한 1:1 TCP 채팅.
서버(대기):  ./chat.py -l
클라이언트:   ./chat.py c2r3s4.42gyeongsan.kr
종료: Ctrl-C  또는  /quit 입력
"""
import socket, sys, threading, argparse

PORT = 9000

def pump_recv(sock):
    try:
        for line in sock.makefile("r", encoding="utf-8", errors="replace"):
            # 받은 줄 출력 (내 프롬프트 위로 깔끔하게)
            sys.stdout.write("\r\033[K상대> " + line)
            sys.stdout.write("나> ")
            sys.stdout.flush()
    except OSError:
        pass
    print("\r\033[K[연결 끊김]")
    import os; os._exit(0)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("host", nargs="?", help="접속할 상대 호스트 (생략하면 대기 모드)")
    ap.add_argument("-l", "--listen", action="store_true", help="서버로 대기")
    ap.add_argument("-p", "--port", type=int, default=PORT)
    a = ap.parse_args()

    if a.listen or not a.host:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("0.0.0.0", a.port))
        srv.listen(1)
        print(f"[포트 {a.port} 에서 대기 중...]")
        conn, addr = srv.accept()
        print(f"[{addr[0]} 연결됨]")
    else:
        conn = socket.create_connection((a.host, a.port))
        print(f"[{a.host}:{a.port} 접속됨]")

    threading.Thread(target=pump_recv, args=(conn,), daemon=True).start()

    try:
        while True:
            msg = input("나> ")
            if msg.strip() == "/quit":
                break
            conn.sendall((msg + "\n").encode("utf-8"))
    except (EOFError, KeyboardInterrupt):
        pass
    finally:
        conn.close()
        print("\n[종료]")

if __name__ == "__main__":
    main()
