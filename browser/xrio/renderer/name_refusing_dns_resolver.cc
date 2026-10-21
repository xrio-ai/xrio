// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/name_refusing_dns_resolver.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "base/task/sequenced_task_runner.h"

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
    // CreateAndResolve's caller holds the resolver only once Start returns,
    // and WebRTC destroys a resolver from its callback, so the callback runs
    // from a task, which owns it. The weak pointer drops the task if the
    // resolver goes first: the interface promises no callback after that.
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

class NameRefusingDnsResolverFactory final
    : public webrtc::AsyncDnsResolverFactoryInterface {
 public:
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> Create() override {
    return std::make_unique<NameRefusingDnsResolver>();
  }
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> CreateAndResolve(
      const webrtc::SocketAddress& address,
      absl::AnyInvocable<void()> callback) override {
    auto resolver = Create();
    resolver->Start(address, std::move(callback));
    return resolver;
  }
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> CreateAndResolve(
      const webrtc::SocketAddress& address,
      int family,
      absl::AnyInvocable<void()> callback) override {
    auto resolver = Create();
    resolver->Start(address, family, std::move(callback));
    return resolver;
  }
};

}  // namespace

std::unique_ptr<webrtc::AsyncDnsResolverFactoryInterface>
CreateNameRefusingDnsResolverFactory() {
  return std::make_unique<NameRefusingDnsResolverFactory>();
}

}  // namespace xrio
