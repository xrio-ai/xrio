// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/name_refusing_socket_factory.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "base/task/sequenced_task_runner.h"
#include "third_party/webrtc/api/async_dns_resolver.h"
#include "third_party/webrtc/api/environment/environment.h"
#include "third_party/webrtc/rtc_base/async_packet_socket.h"
#include "third_party/webrtc/rtc_base/socket_address.h"

namespace xrio {
namespace {

class NameRefusingDnsResolver final : public webrtc::AsyncDnsResolverInterface,
                                      public webrtc::AsyncDnsResolverResult {
 public:
  void Start(const webrtc::SocketAddress& address,
             absl::AnyInvocable<void()> callback) override {
    Fail(std::move(callback));
  }
  void Start(const webrtc::SocketAddress& address,
             int family,
             absl::AnyInvocable<void()> callback) override {
    Fail(std::move(callback));
  }
  const webrtc::AsyncDnsResolverResult& result() const override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return *this;
  }

  bool GetResolvedAddress(int family,
                          webrtc::SocketAddress* address) const override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return false;
  }
  // Blink's own resolver reports a name with no address as -1.
  int GetError() const override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return -1;
  }

 private:
  void Fail(absl::AnyInvocable<void()> callback) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    // A caller may hold the resolver only once Start returns, and WebRTC may
    // destroy it from its callback, so the callback runs from a task, which
    // owns it. The weak pointer drops the task if the resolver goes first:
    // the interface promises no callback after that.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&NameRefusingDnsResolver::RunCallback,
                       weak_factory_.GetWeakPtr(), std::move(callback)));
  }

  void RunCallback(absl::AnyInvocable<void()> callback) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    std::move(callback)();
  }

  SEQUENCE_CHECKER(sequence_checker_);
  base::WeakPtrFactory<NameRefusingDnsResolver> weak_factory_{this};
};

class NameRefusingPacketSocketFactory final
    : public webrtc::PacketSocketFactory {
 public:
  explicit NameRefusingPacketSocketFactory(webrtc::PacketSocketFactory& sockets)
      : sockets_(sockets) {}

  std::unique_ptr<webrtc::AsyncPacketSocket> CreateUdpSocket(
      const webrtc::Environment& env,
      const webrtc::SocketAddress& address,
      uint16_t min_port,
      uint16_t max_port) override {
    return sockets_->CreateUdpSocket(env, address, min_port, max_port);
  }
  std::unique_ptr<webrtc::AsyncListenSocket> CreateServerTcpSocket(
      const webrtc::Environment& env,
      const webrtc::SocketAddress& local_address,
      uint16_t min_port,
      uint16_t max_port,
      int opts) override {
    return sockets_->CreateServerTcpSocket(env, local_address, min_port,
                                           max_port, opts);
  }
  std::unique_ptr<webrtc::AsyncPacketSocket> CreateClientTcpSocket(
      const webrtc::Environment& env,
      const webrtc::SocketAddress& local_address,
      const webrtc::SocketAddress& remote_address,
      const webrtc::PacketSocketTcpOptions& tcp_options) override {
    return sockets_->CreateClientTcpSocket(env, local_address, remote_address,
                                           tcp_options);
  }
  std::unique_ptr<webrtc::AsyncPacketSocket> CreateClientUdpSocket(
      const webrtc::Environment& env,
      const webrtc::SocketAddress& local_address,
      const webrtc::SocketAddress& remote_address,
      uint16_t min_port,
      uint16_t max_port,
      const webrtc::PacketSocketTcpOptions& options) override {
    return sockets_->CreateClientUdpSocket(env, local_address, remote_address,
                                           min_port, max_port, options);
  }
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> CreateAsyncDnsResolver()
      override {
    return std::make_unique<NameRefusingDnsResolver>();
  }

 private:
  const raw_ref<webrtc::PacketSocketFactory> sockets_;
};

}  // namespace

std::unique_ptr<webrtc::PacketSocketFactory>
CreateNameRefusingPacketSocketFactory(webrtc::PacketSocketFactory& sockets) {
  return std::make_unique<NameRefusingPacketSocketFactory>(sockets);
}

}  // namespace xrio
